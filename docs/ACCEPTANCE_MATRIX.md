# 验收矩阵（AstrBot 前端 × MohoBot 后端）

方案 §3.6 的页面级验收清单：9 个侧边栏入口 + chat / settings / auth，
逐页列出**可点动作**、前端实际调用与期望状态。API 层自动验收见
`scripts/acceptance-check.mjs`（起临时 AdminServer 爬全部 v1 路由）；
本文是它的人工对照表，状态变化时两边一起更新。覆盖 12 个入口、115 行可点动作（同状态的批量动作合并一行）。

## 基线（2026-12-12，integration `50503e8`）

- 侧边栏 9 入口（`dashboard/src/layouts/full/vertical-sidebar/sidebarItem.ts`）：
  `/welcome`、`/bots`、`/providers`、`/extension`、`/config`、`/data`、
  `/persona`、`/knowledge-base`、`/tasks`；另加 `/chat`、`/settings`、
  `/auth/login`、`/auth/setup`。
- 已分发的 v1 注册表（`src/admin/v1/domains/index.ts` barrel）只有
  `degraded-all.ts` + `legacy.ts` 两份：**337 条路由 = real 15 /
  degraded 313 / unsupported 9**（json 300、binary 17、multipart 13、
  sse 4、ws 3；read 162、impact 123、dangerous 35、reversible 17）。
- 前端生成 SDK（`dashboard/src/api/generated/openapi-v1/sdk.gen.ts`）
  334 个操作**全部已登记**（334/334），所以当前不存在未登记 404；
  未实现功能走 degraded 空态/明确错误，而不是死按钮。
- 多个 domain 文件已写好但**尚未接线**（见附录 C），其路由当前仍由
  degraded-all 的同名条目应答，因此下表按**当前注册表 status** 标注，
  不按 domain 文件的自称状态标注。接线完成后须逐行翻转并重跑脚本。
- MohoBot 专属页（bots/providers/tasks/persona 的 moho tab/data 的
  logs+sessions/welcome/settings 的 access 区）走 legacy `/api/*`
  （`dashboard/src/api/moho.ts`），是既有真实后端，下表标 `real (legacy)`；
  验收脚本只爬 `/api/v1`，legacy 面由既有 server 测试覆盖。

## 期望状态定义

| 期望 | 含义 | 验收判据 |
| --- | --- | --- |
| `real` | 真实现，数据落 MohoBot 后端 | 读 200 + ok envelope；写成功且可回读 |
| `real (legacy)` | 走 `/api/*` 既有实现 | 同上（envelope 为 `{ok,...}`） |
| `degraded` | 未实现但已登记 | 读：200 空态（列表为空、详情为 `{}`、binary 为空流）；写/流：409 + error envelope，页面显式报错，**绝不假成功** |
| `unsupported` | 明确不支持 | 写：409/501 + error envelope，页面显式报错 |
| `隐藏` | 前端不应出现入口（无侧边栏、重定向、孤儿组件、已移除 tab） | 导航不可达；直达 URL 应重定向到对应入口 |

通用判据（脚本自动断言）：无未登记 404（`route not found`）、
bootstrap admin 无 403（白名单为空）、envelope 形状
`{status:'ok',data}` / `{status:'error',message,data:{}}`、
confirmation 路由经 `POST /api/confirmations` nonce 链
（前端 `dashboard/src/api/http.ts` 对 v1 写请求自动补 nonce 重试一次）。

---

## 1. 总览 `/welcome`（WelcomePage + OverviewStatus）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 打开总览看运行状态/指标 | `GET /api/status`、`GET /api/metrics`（mohoApi） | real (legacy) | 状态卡有真实 bot/指标数据，不报错 |
| 侧边栏页脚版本号 | 前端 `commonStore.fetchAstrBotVersion()` 为空桩，未调用 `GET /api/v1/stats/version`（API 本身 real） | degraded（UI 未接） | 当前页脚版本号为空；接上 v1 version 后应显示 MohoBot 版本 |
| 总览统计区（AstrBot 形状） | `GET /api/v1/stats` | real | bots/online/sessions/metrics 有值 |
| 启动时长/存储/token 统计 | `GET /api/v1/stats/start-time`、`/stats/storage`、`/stats/provider-tokens` | degraded | 200 空态（0/空列表），不报错；数值不可信，勿当真实计量 |
| 更新日志/首启提示 | `GET /api/v1/changelogs`、`GET /api/v1/changelogs/{version}`、`GET /api/v1/stats/first-notice` | degraded | 空列表/空对象，弹窗不出现或为空 |
| 检查更新/升级 | `GET /api/v1/updates/check`、`/updates/releases`、`POST /api/v1/updates/core`、`/updates/dashboard`、`GET /api/v1/updates/progress/{task_id}` | degraded | 读为空态；升级写 409 显式失败（联网升级不在范围，见 ASTRBOT_PARITY） |
| 跳转平台页链接 | 路由 `/platforms` | 隐藏 | 无侧边栏入口；页面内链接可达 PlatformPage（legacy 列表），但不应新增导航 |

## 2. 平台/机器人 `/bots`（moho BotsPage）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 机器人列表/刷新 | `GET /api/bots` | real (legacy) | Discord bot 真实列表 |
| 查看网关状态 | `GET /api/bots/{botId}/gateway` | real (legacy) | connected/reconnects 真实 |
| 查看 bot 插件 | `GET /api/bots/{botId}/plugins` | real (legacy) | 本地插件列表 |
| 重载插件 | `POST /api/bots/{botId}/plugins/{pluginId}/reload`（confirmation） | real (legacy) | 输入「确认」后真重载 |
| 重启 bot | `POST /api/bots/{botId}/restart`（confirmation） | real (legacy) | 真重启该 bot |
| Discord 服务器清单/规划 | `GET /api/guild/inventory`、`POST /api/guild/plan` | real (legacy) | 清单/规划为真实数据；apply 不在此页暴露 |
| AstrBot 形状 bot 列表/统计/类型 | `GET /api/v1/bots`、`GET /api/v1/bots/stats`、`GET /api/v1/bot-types` | real | 仅 discord 一种类型；供 chat/config 选择器用 |
| AstrBot 平台新建/编辑/删除/启停/测试/注册 | `POST/PUT/DELETE /api/v1/bots*`、`PATCH /api/v1/bots/enabled`、`POST /api/v1/bots/test`、`POST /api/v1/bot-types/{bot_type}/registration` | degraded（UI 隐藏） | `components/platform/*` 为孤儿组件、无入口；直调 API 读为空态、写 409，不假成功。bot 配置仍走文件 |

## 3. 模型提供商 `/providers`（moho ProviderPage）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 提供商列表/刷新 | `GET /api/providers` | real (legacy) | bot 配置投影的真实 provider/model（密钥不外显） |
| 探测 | `POST /api/providers/{providerId}/probe` | real (legacy) | 真实健康探测结果 |
| 任务路由展示 | 列表响应内 `taskRoutes` | real (legacy) | 只读展示 |
| AstrBot 形状列表/详情/测试 | `GET /api/v1/providers`、`GET /api/v1/providers/by-id`、`POST /api/v1/providers/test` | real | 与 legacy 同源投影；test 为真实 probe |
| provider schema/来源列表/来源模型/embedding 维度 | `GET /api/v1/providers/schema`、`GET /api/v1/provider-sources*`、`GET /api/v1/providers/embedding-dimension` | degraded | 200 空态（空 schema/空列表/0 维）；provider 列表选择器走 real 的 `GET /api/v1/providers` 不受影响，但 schema 驱动的编辑表单为空 |
| 新建/编辑/删除/启停 provider 与来源（chat/config 弹窗可达） | `POST/PUT/DELETE /api/v1/providers*`、`POST /api/v1/providers/enabled`、`POST/PUT /api/v1/provider-sources*` | unsupported / degraded | 写 409 显式失败（配置走文件）；其中 `DELETE /api/v1/provider-sources/by-id` 当前**假成功**，见附录 B |
| 模型健康/用量页 | 路由 `/models`（moho ModelsPage） | 隐藏 | 无侧边栏入口；直达可用 legacy `/api/models*`，不应新增导航 |

## 4. 扩展 `/extension`（plugins / mcp 两 tab）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 已装插件列表/详情 | `GET /api/v1/plugins`、`GET /api/v1/plugins/by-id`、`GET /api/v1/plugins/{plugin_id}` | degraded | 200 空列表/空详情，页面为空态不报错（本地插件真列表在 /bots 页 legacy 面） |
| 插件启停/重载/卸载/更新/日志级别 | `PATCH /api/v1/plugins/enabled`、`POST /api/v1/plugins/reload`、`DELETE /api/v1/plugins/by-id`、`POST /api/v1/plugins/update` 等 | degraded | 写 409 显式失败，不假成功 |
| 插件配置查看/保存、配置文件 | `GET/PUT /api/v1/plugins/config`、`GET/POST/DELETE /api/v1/plugins/config-files` 等 | degraded | 读空态、写 409 |
| README/更新日志 | `GET /api/v1/plugins/readme`、`GET /api/v1/plugins/changelog`（binary） | degraded | 200 空流，弹窗为空不报错 |
| 插件市场/远程安装（github/git/url/上传）/校验仓库 | `GET /api/v1/plugins/market`、`POST /api/v1/plugins/install/*`、`POST /api/v1/plugins/validate/repo` | degraded | 市场空列表；安装写 409（远程安装不在范围） |
| 插件来源管理 | `GET/POST/PUT/DELETE /api/v1/plugin-sources*` | degraded | 读空态、写 409 |
| 失败插件列表/重载/卸载 | `GET /api/v1/plugins/failed`、`POST /api/v1/plugins/failed/{plugin_id}/reload` 等 | degraded | 空列表；写 409 |
| 插件页面/视图（侧边栏动态项、PluginViewFrame） | `GET /api/v1/plugins/views`、`/plugins/pages`、`/plugins/{plugin_id}/views/{view_name}` 等 | degraded | 空列表，侧边栏不出现插件页；直调读为空态 |
| 插件控制台日志 | `GET /api/v1/logs/history`、`GET /api/v1/logs/live`（sse） | degraded | 历史空列表；live 流 409 显式失败（ConsoleDisplayer 应显示断开而非假装连接） |
| MCP 服务器列表 | `GET /api/v1/mcp/servers` | degraded | 200 空列表（MohoBot MCP 真状态在 legacy `/api/mcp/*`，此页未接） |
| MCP 新建/编辑/删除/启停/测试 | `POST/PUT/DELETE /api/v1/mcp/servers*`、`PATCH .../enabled`、`POST .../test` | degraded | 写 409；test 为 read 风险但 degraded 空态，结果不可信 |
| 命令/工具面板（chat 输入框组件面板） | `GET /api/v1/commands`、`GET /api/v1/commands/conflicts`、`PATCH /api/v1/commands/{command_id}`、`GET /api/v1/tools`、`PATCH /api/v1/tools/{tool_id}/enabled|permission` | degraded | 列表空态；改名/启停/权限写 409 |
| Skills 列表/上传/启停/删除/文件 | `GET/POST /api/v1/skills*`（含 neo/*） | degraded | 读空态（persona 表单 skill 选择器为空）；写 409 |
| 组件 tab（AstrBot #plugin-components） | — | 隐藏 | 已移除，旧 hash 重定向到插件详情 |

## 5. 配置 `/config`（ConfigPage）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 配置档案列表/查看 | `GET /api/v1/config-profiles`、`GET /api/v1/config-profiles/{config_id}`、`GET /api/v1/config-profiles/schema` | degraded | 200 空列表/空 schema，页面渲染为空态（config domain 已写未接线，附录 C） |
| 配置档案新建/保存/重命名/删除 | `POST/PUT/PATCH/DELETE /api/v1/config-profiles*` | degraded | 写 409 显式失败，不假装已保存 |
| 系统配置查看/保存 | `GET /api/v1/system-config`、`GET /api/v1/system-config/schema`、`GET /api/v1/system-config/runtime`、`PUT /api/v1/system-config` | degraded | 读空对象、写 409；真实配置发布走 legacy `/api/config/*` 流程 |
| 会话映射（config-routes） | `GET/PUT /api/v1/config-routes`、`PUT/DELETE /api/v1/config-routes/{umo}` | degraded | 读空态、写 409 |
| 会话规则/分组/覆盖（SessionMappingsDialog 等） | `GET/POST /api/v1/sessions/rules*`、`GET/POST/PUT/DELETE /api/v1/session-groups*`、`GET /api/v1/sessions/overrides|senders|active-umos` | degraded | 读空态、写 409 |
| 配置表单内选择器（provider/persona/plugin/知识库/agent） | `GET /api/v1/providers/schema`、`/personas`（real）、`/plugins`、`/knowledge-bases`、`/agent-configs`、`/agent-runtimes` | degraded（persona 为 real） | 除 persona 外多为空态；保存配置时注意空选择器不等于无配置 |
| Agent 配置新建/编辑/删除（ConfigItemRenderer） | `POST/PUT/DELETE /api/v1/agent-configs*` | degraded | 写 409 |
| T2I 模板（ConfigItemRenderer） | `GET/POST/PUT/DELETE /api/v1/t2i/templates*` | degraded | 读空态、写 409 |
| 测试配置（StandaloneChat） | chat 相关 v1（见 §10） | degraded | 发送 409 显式失败，不假装回复 |
| 旧路由 `/normal`、`/session-management` | 重定向 `/config`、`/config?scope=sessions` | 隐藏 | 直达应重定向，不出现独立页 |

## 6. 数据 `/data`（conversations / logs / sessions 三 tab）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 对话列表/筛选/详情 | `GET /api/v1/conversations`、`GET /api/v1/conversations/filter-options`、`GET /api/v1/conversations/{conversation_id}` | degraded | 200 空列表/空详情，页面为空态（Discord 会话真数据在 sessions tab legacy 面） |
| 对话改名/删/批量删/改消息/导出 | `PATCH/DELETE /api/v1/conversations*`、`POST /api/v1/conversations/batch-delete`、`PUT .../messages`、`POST /api/v1/conversations/export` | degraded | 写 409；export 为 read 风险空态，导出文件不可信 |
| 日志 tab 查看/刷新 | `GET /api/logs`（mohoApi） | real (legacy) | 真实日志 |
| 日志导出 NDJSON | 前端本地导出已加载日志 | real (legacy) | 导出内容与页面一致 |
| AstrBot 日志历史/导出/实时 | `GET /api/v1/logs/history`、`GET /api/v1/logs/export`、`GET /api/v1/logs/live` | degraded | 历史空、导出 url 为 null、live 409 |
| Trace 历史/详情/设置 | `GET /api/v1/trace/history`、`GET /api/v1/trace/{trace_id}`、`GET/PUT /api/v1/trace/settings` | degraded（UI 隐藏） | TraceDisplayer 为孤儿组件无入口；直调读空态、写 409 |
| 会话 tab（会话/聊天记录/Discord 记录/审计） | `GET /api/ops/sessions`、`/api/ops/chat-log`、`/api/ops/discord-chat-log`、`/api/admin/audit`、`/api/social/disclosure-audit`、`/api/ops/operator-audit` | real (legacy) | 真实记录 |
| 删除会话 | `DELETE /api/ops/sessions/{sessionKey}` | real (legacy) | 真删除 |
| 旧路由 `/conversation`、`/console`、`/sessions` | 重定向到 data 对应 tab | 隐藏 | 直达应重定向 |

## 7. 人格 `/persona`（PersonaManager + moho 五 tab）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 人格列表/树 | `GET /api/v1/personas`、`GET /api/v1/personas/tree` | real | CharacterCatalog 真实列表 |
| 人格详情 | `GET /api/v1/personas/by-id?persona_id=` | real | 真实详情；不存在 id 返回 entity 404（非未登记） |
| 新建/导入人格 | `POST /api/v1/personas`（confirmation） | real | 落盘 character 文件，可回读；prompt 过短等校验错误显式返回 |
| 编辑人格 | `PUT /api/v1/personas/by-id`（confirmation） | real | 真更新 |
| 删除人格 | `DELETE /api/v1/personas/by-id` | unsupported | 409 显式失败（catalog 无删除），不假成功 |
| 文件夹列表 | `GET /api/v1/persona-folders` | degraded | 200 空列表（无文件夹层级） |
| 文件夹新建/改名/删除、移动/排序 | `POST/PUT/DELETE /api/v1/persona-folders*`、`POST /api/v1/personas/move|reorder` | degraded | 期望写 409；当前**假成功**（返回 ok/201 但不落盘），见附录 B |
| 世界 tab | `GET /api/world`、`/api/world/day-plan`、`/api/world/schedule`、`POST /api/world/tick|events`、`POST /api/world/schedule/{id}/trust` | real (legacy) | 真实世界状态与推进 |
| 设备 tab | `GET /api/device`、`POST /api/device/transition` | real (legacy) | 真实设备状态迁移 |
| 好感度 tab | `GET /api/affinity`、`POST /api/affinity/adjust`（confirmation） | real (legacy) | 真调整 |
| 记忆 tab | `GET /api/memory`、`GET/DELETE /api/memory/{key}` | real (legacy) | 真实记忆条目 |
| 黑话 tab | `GET /api/memory/jargon`（及 approve/reject legacy） | real (legacy) | 真实黑话列表 |
| 旧路由 `/world`、`/device`、`/affinity`、`/memory`、`/jargon` | 重定向到 persona 对应 tab | 隐藏 | 直达应重定向 |

## 8. 知识库 `/knowledge-base`（KBList / KBDetail / DocumentDetail）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 知识库列表/详情/统计 | `GET /api/v1/knowledge-bases`、`GET /api/v1/knowledge-bases/{kb_id}`、`GET .../stats` | degraded | 200 空列表/空详情（knowledge domain 已写未接线；真数据在 legacy `/api/knowledge-bases*`，此页未接） |
| 新建/编辑/删除知识库 | `POST/PUT/DELETE /api/v1/knowledge-bases*` | degraded | 写 409 显式失败 |
| 文档列表/详情 | `GET .../documents`、`GET .../documents/{document_id}` | degraded | 空态 |
| 上传/导入文档（文件/URL）、删文档 | `POST .../documents`（multipart）、`POST .../documents/import|import-url`、`DELETE .../documents/{document_id}` | degraded | 写 409（含 multipart digest confirmation 链） |
| 分块列表/删分块 | `GET .../chunks`、`DELETE .../chunks/{chunk_id}` | degraded | 空列表；删 409 |
| 检索测试 | `POST .../retrieve` | degraded | read 风险空态，结果为空不可信 |
| 任务进度 | `GET /api/v1/knowledge-bases/tasks/{task_id}` | degraded | 空对象 |
| embedding provider 选择器 | `providerApi.listByProviderType` → `GET /api/v1/providers` | real | 列表真实；schema 类 degraded 空态（见 §3） |

## 9. 定时任务 `/tasks`（moho TasksPage）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 任务列表/刷新 | `GET /api/tasks` | real (legacy) | 真实任务 |
| 运行/暂停/恢复任务 | `POST /api/tasks/{taskId}/run|pause|resume` | real (legacy) | 真控制 |
| 未来任务列表/调度/对账 | `GET /api/tasks/future`、`POST /api/tasks/future/schedule`、`POST /api/tasks/future/{taskId}/reconcile` | real (legacy) | 真调度与对账 |
| AstrBot cron 任务 CRUD/运行 | `GET/POST/PATCH/DELETE /api/v1/cron/jobs*`、`POST /api/v1/cron/jobs/{job_id}/run` | degraded（UI 隐藏） | 前端 cronApi 无调用方；直调读空态、写 409 |
| 旧路由 `/cron` | 重定向 `/tasks` | 隐藏 | 直达应重定向 |

## 10. 聊天 `/chat`、`/chat/:conversationId`（ChatPage/Chat.vue；侧边栏聊天入口）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 会话列表/新建/打开/改名/删除/批量删 | `GET/POST/PATCH/DELETE /api/v1/chat/sessions*`、`POST /api/v1/chat/sessions/batch-delete`、`GET /api/v1/chat/sessions/new` | degraded | 读空列表、写 409；页面为空态，不能新建会话属已知降级 |
| 发送消息（SSE）/停止/续流 | `POST /api/v1/chat`（sse）、`POST /api/v1/chat/sessions/{id}/stop`、`GET /api/v1/chat/runs/{run_id}/stream` | degraded | 409 error envelope 显式失败，不假装流式回复 |
| WebSocket 连接 | `GET /api/v1/chat/ws`、`GET /api/v1/unified-chat/ws`、`GET /api/v1/live-chat/ws` | degraded | upgrade 拒绝 501 + error envelope；前端应显示断开 |
| 消息编辑/重新生成 | `PATCH /api/v1/chat/sessions/{id}/messages/{mid}`、`POST .../regenerate` | degraded | 写 409 |
| 线程（thread）新建/查看/删除/发消息 | `POST/GET/DELETE /api/v1/chat/threads*`、`POST /api/v1/chat/threads/{id}/messages`（sse） | degraded | 读空态、写/流 409 |
| 项目列表/新建/编辑/删除/会话归属 | `GET/POST/PATCH/DELETE /api/v1/chat/projects*` | degraded | 读空态、写 409 |
| 项目工作区文件浏览/查看/下载 | `GET /api/v1/chat/projects/{id}/workspace/files|file|file/download` | degraded | 列表空态、binary 空流 |
| 附件上传（分片）/按名读取/内容 | `POST /api/v1/files`、`POST /api/v1/files/upload/init|chunk|complete|abort|status`、`GET /api/v1/file`、`GET /api/v1/files/content`、`GET /api/v1/files/tokens/{file_token}` 等 | degraded | 上传写 409；读 binary 空流（files domain 已写未接线） |
| 语音转写 | `POST /api/v1/chat/transcriptions`（multipart） | degraded | 409 显式失败 |
| 模型/provider 选择与配置弹窗 | `GET /api/v1/providers`（real）、provider CRUD（unsupported/degraded） | real / unsupported | 选择列表真实；改 provider 配置 409（见 §3） |
| 聊天配置/视图/workbench | `GET /api/v1/chat/configs`、`GET /api/v1/chat/views/{view_id}`、`GET /api/v1/chat/workbench/views*`、`POST .../actions` | degraded | 读空态、写 409 |
| IM 机器人/消息 | `GET /api/v1/im/bots`、`POST /api/v1/im/messages` | degraded | 读空态、写 409 |
| `/chatbox` 独立聊天页 | 同 chat v1 | degraded（隐藏） | 无侧边栏入口；直达同上降级 |
| `/debug` | 重定向 `/chat` | 隐藏 | 直达应重定向 |

## 11. 设置 `/settings`（侧边栏页脚入口，七 section）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 通用/安全 section 系统配置查看保存 | `GET/PUT /api/v1/system-config` | degraded | 读空对象、写 409（见 §5） |
| 临时存储清理 | `GET /api/v1/stats/storage`、`POST /api/v1/stats/storage/cleanup` | degraded | 存储数为空态 0；清理期望 409，当前**假成功** `{cleaned:true}`，见附录 B |
| 外观（主题/聊天导航） | 本地 customizer store | real（本地） | 纯前端偏好，刷新后保留 |
| 备份列表/新建/进度/下载/校验/导入/删除/重命名/上传 | `GET/POST/DELETE/PATCH /api/v1/backups*`、`POST /api/v1/backups/upload*`（multipart） | degraded | 列表空态、下载 binary 空流、写 409 |
| 日志导出（诊断） | `GET /api/v1/logs/export` | degraded | url 为 null，不产生假文件 |
| 重启 | `POST /api/v1/system/restart`（confirmation） | unsupported | 409 显式失败；前端 legacy 回退 `/api/stat/restart-core` 无 route policy（403），Web 端重启当前不可用，仅桌面 bridge 可重启；不假装重启 |
| 访问控制：用户列表/新建/编辑/改密 | `GET/POST/PATCH /api/admin/users*`、`POST /api/admin/users/{id}/password` | real (legacy) | 真实账号管理（confirmation 链） |
| 访问控制：会话/临时令牌 | `GET /api/auth/sessions`、`DELETE /api/auth/sessions/{id}`、`GET /api/auth/temporary-tokens` | real (legacy) | 真实会话/令牌列表与撤销 |
| OpenAPI/API Key 列表/新建/撤销/删除 | `GET/POST/DELETE /api/v1/api-keys*`、`POST /api/v1/api-keys/{key_id}/revoke` | degraded | 列表空态；写 409，不产生假 key（account domain 已写未接线且当前 import 失败，附录 C） |
| 资源 section 外链/动作 | 本地 resourceItems | real（本地） | 仅前端动作；涉及更新/代理测速的 v1（`POST /api/v1/stats/ghproxy|pypi-index/*`、`POST /api/v1/pip/install`）为 degraded 空态/409 |
| 旧路由 `/users`、`/system` | 重定向 `/settings#access`、`/settings#system-config` | 隐藏 | 直达应重定向 |

## 12. 认证 `/auth/login`、`/auth/setup`（+ 顶栏账号菜单）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 打开登录页查 setup 状态 | `GET /api/v1/auth/setup-status`（public） | degraded | 200 `{initialized:true,setup_required:false}` 形状兼容；`users` 字段缺失前端读为 0；auth domain 接线后应返回真实 initialized/users |
| 登录 | `POST /api/v1/auth/login`（public，前端 auth store 无 legacy 回退） | degraded（当前不可用） | 当前分发面为 legacy 占位，409「v1 login is not wired yet」；auth domain 未接线前页面登录必失败，属集成阻塞而非降级可用 |
| 首次 setup | `POST /api/v1/auth/setup`（public，无回退） | degraded（当前不可用） | 当前 409 显式失败；auth domain 接线前首次初始化走不通页面路径（legacy `POST /api/setup/init` 仍在但前端不调用） |
| 当前用户 | `GET /api/v1/auth/me` | real | username/role/permissions 真实 |
| 顶栏改账号（用户名/密码） | `PATCH /api/v1/auth/account` | degraded | 409 显式失败，不假装已改（account domain 未接线） |
| 登出 | `POST /api/v1/auth/logout`（无回退） | degraded | 当前**假成功**（ok 但不撤销会话），见附录 B；页面清本地 token 跳登录页，但服务端 session 仍有效，属安全遗留 |
| TOTP 设置/恢复 | `POST /api/v1/auth/totp/setup|recovery`（public） | degraded（隐藏） | 无 UI 入口（不在范围）；直调 409 |
| Webhook 平台回调 | `GET/POST /api/v1/webhooks/platforms/{webhook_uuid}`（public） | degraded（隐藏） | 无 UI；读空态、写 409，不处理真实回调 |
| 登录成功后跳转 | auth store / LoginPage `router.push('/dashboard/default')` | 隐藏（路由不存在） | 路由表无 `/dashboard/default` 且无 catch-all，登录接通后会跳空白页；应改为 `/welcome`，属前端遗留 |
| 未登录访问受保护页 | 路由守卫 → `/auth/login` | real（前端） | 无 token 直达 /welcome 等应跳登录；API 匿名 session 路由 401 envelope |

---

## 附录 A：注册表按域计数（当前分发面）

| 域前缀 | 路由数 | real | degraded | unsupported |
| --- | ---: | ---: | ---: | ---: |
| agent-configs / agent-runtimes | 6 | 0 | 6 | 0 |
| api-keys | 4 | 0 | 4 | 0 |
| auth | 8 | 1 | 7 | 0 |
| backups | 14 | 0 | 14 | 0 |
| bot-types / bots | 15 | 3 | 12 | 0 |
| changelogs | 2 | 0 | 2 | 0 |
| chat / live-chat / unified-chat / im | 38 | 0 | 38 | 0 |
| commands / tools | 6 | 0 | 6 | 0 |
| config-profiles / config-routes / system-config | 15 | 0 | 15 | 0 |
| conversations / session-groups / sessions | 18 | 0 | 18 | 0 |
| cron | 5 | 0 | 5 | 0 |
| file / files | 13 | 0 | 13 | 0 |
| knowledge-bases | 16 | 0 | 16 | 0 |
| logs / trace | 7 | 0 | 7 | 0 |
| mcp | 11 | 0 | 11 | 0 |
| persona-folders / personas | 15 | 5 | 9 | 1 |
| pip / updates / stats / system | 19 | 3 | 15 | 1 |
| plugin-sources / plugins / skills | 84 | 0 | 84 | 0 |
| provider-sources / providers | 31 | 3 | 21 | 7 |
| t2i | 8 | 0 | 8 | 0 |
| webhooks | 2 | 0 | 2 | 0 |
| **合计** | **337** | **15** | **313** | **9** |

real 的 15 条：`GET auth/me`、`GET bots`、`GET bots/stats`、
`GET bot-types`、`GET stats`、`GET stats/version`、`GET stats/versions`、
`GET personas`、`GET personas/tree`、`GET personas/by-id`、
`POST personas`、`PUT personas/by-id`、`GET providers`、
`GET providers/by-id`、`POST providers/test`（均 `/api/v1` 前缀）。

## 附录 B：验收脚本当前运行结果（2026-12-12，基线同上）

`node scripts/acceptance-check.mjs`（临时 rootDir + MemoryStorage +
bootstrap admin + 无网络 provider 投影，约 0.6s）：

- registry 337（real 15 / degraded 313 / unsupported 9）；
  SDK 覆盖 334/334；侧边栏 9 入口齐全；
  probe：未知 v1 路由 envelope 404 ✓、匿名 session 路由 envelope 401 ✓。
- 爬取 337 条：**通过 329，失败 8**；HTTP 分布
  200×166、201×2、409×166、501×3。无未登记 404、无 403、
  无 envelope 形状错误、无 5xx（501 为 ws degraded 预期拒绝）。
- 8 条失败全部是 legacy degraded 写**假成功**（退出码 1，未改断言凑绿）：

  | 路由 | 当前行为 | 应改为 |
  | --- | --- | --- |
  | `POST /api/v1/stats/storage/cleanup` | 200 `{cleaned:true}` 不清理 | 409 error 或真清理 |
  | `POST /api/v1/personas/move` | 200 no-op | 409 error 或真移动 |
  | `POST /api/v1/personas/reorder` | 200 no-op | 409 error 或真排序 |
  | `POST /api/v1/persona-folders` | 201 假文件夹不落盘 | 409 error 或真建 |
  | `PUT /api/v1/persona-folders/{folder_id}` | 200 假改名 | 409 error 或真改 |
  | `DELETE /api/v1/persona-folders/{folder_id}` | 200 `{deleted:true}` | 409 error 或真删 |
  | `DELETE /api/v1/provider-sources/by-id` | 200 `{deleted:true}` | 409 error 或真删 |
  | `POST /api/v1/auth/logout` | 200 ok 但不撤销会话（前端无回退） | 真撤销 session |

  框架集成（domain 接线）完成后这 8 条应被真实现或显式错误取代；
  在此之前脚本保持红灯是预期状态，失败清单即待修清单。

## 附录 C：已实现未接线 domain 与集成前置（框架未完成项）

以下文件在仓库中存在且多有单测，但**不在 barrel 分发面内**，
其路由当前仍按 degraded 应答（上表已按此标注）：

| 文件 | 自称路由（real/degraded） | 接线阻塞 |
| --- | --- | --- |
| `domains/bots.ts` | 16（8/8） | 与 degraded-all/legacy 重复登记 |
| `domains/config.ts`（+config-store） | 11（11/0） | 路由表在 config-store 描述符，非字面量，生成工具提取不到 |
| `domains/files.ts` | 13（13/0） | 与 degraded-all 重复；生产未注入 filesStore |
| `domains/knowledge.ts` | 20（15/5） | 与 degraded-all 重复 |
| `domains/logs.ts` | 3（2/1） | 与 degraded-all 重复 |
| `domains/personas.ts` | 15（15/0） | 与 legacy/degraded-all 重复 |
| `domains/providers.ts` | 29（29/0） | 与 legacy/degraded-all 重复 |
| `domains/stats.ts` | 8（7/1） | 与 legacy 重复 |
| `domains/account.ts` | 9（7/2，静态提取） | **import 即抛**：`account.update` confirmation 无 permission 绑定 |
| `domains/auth.ts` | 6（6/0，静态提取） | **import 即抛**：`v1.auth.setup` dangerous 未设 confirmation；生产未注入 v1Auth hooks |

集成时至少要处理：① 修复 account/auth 的 defineRoute 契约违规；
② 从 legacy/degraded-all 删除被接管条目并重跑
`gen-degraded-all.mjs`（ratchet 只许缩小）；
③ barrel 生成器目前会把 `*-store.ts` 也当 domain 导入
（无 `routes` 导出），需排除或改名；④ 重跑 `gen-domain-barrel.mjs`
与 `gen-openapi.mjs`（当前三者 `--check` 均失败：barrel stale、
degraded stale、openapi 因重复路由抛错）；⑤ 生产装配
（`src/index.ts`）注入 v1Auth/v1Facades/filesStore；
⑥ 接线后逐行翻转本矩阵期望并重跑验收脚本，real 数应显著上升、
附录 B 的 8 条假成功应清零。

## 维护约定

- 新增/接线 domain、改 route status、改侧边栏或路由时，同步改本表
  对应行与附录 A/B 数字；数字以 `node scripts/acceptance-check.mjs`
  输出为准，不手算。
- degraded 写假成功是红线：新路由要么 real 落盘，要么 409/501
  显式错误；脚本的 degraded-fake-success 断言不许加白名单绕过，
  403/404 白名单新增必须写明理由。
- 页面级点击验收（Playwright）未做：浏览器下载体积大且当前
  /data 空间紧张，先以 API 层爬取 + 本矩阵人工对照为准；
  待 real 面扩大后再评估补浏览器 E2E。
