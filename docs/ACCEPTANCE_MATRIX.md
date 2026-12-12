# 验收矩阵（AstrBot 前端 × MohoBot 后端）

方案 §3.6 的页面级验收清单：9 个侧边栏入口 + chat / settings / auth，
逐页列出**可点动作**、前端实际调用与期望状态。API 层自动验收见
`scripts/acceptance-check.mjs`（起临时 AdminServer、跑真实首启 setup 与
payload fixture，再爬全部 v1 路由）；本文是它的人工对照表，状态变化时
两边一起更新。覆盖 12 个入口、122 行可点动作（同状态的批量动作合并一行）。

## 基线（2026-12-12，integration `5d68cc6`，integration-wire 后）

- 侧边栏 9 入口（`dashboard/src/layouts/full/vertical-sidebar/sidebarItem.ts`）：
  `/welcome`、`/platforms`、`/providers`、`/extension`、`/config`、`/data`、
  `/persona`、`/knowledge-base`、`/tasks`；另加 `/chat`、`/settings`、
  `/auth/login`、`/auth/setup`。旧 moho `/bots` 页仍有路由、无侧边栏入口。
- 已分发的 v1 注册表（`src/admin/v1/domains/index.ts` barrel）：
  **340 条路由 = real 97 / degraded 242 / unsupported 1**
  （json 302、binary 18、multipart 13、sse 4、ws 3；
  read 158、impact 116、dangerous 38、reversible 28）。
  degraded 棘轮 `degraded-ratchet.json` 243 条，只许缩小。
- 已真实接线的 domain：`account`（含 api-keys、TOTP degraded）、`auth`、
  `bots`（部分）、`config`（config-profiles + system-config）、`files`、
  `logs`（history/export）、`personas`（含 persona-folders）、`providers`
  （含 provider-sources）、`stats`（部分）；外加 `degraded-all` 兜底与
  `legacy` 2 条别名（`GET providers/embedding-dimension` degraded、
  `POST providers/enabled` unsupported）。
- 尚未接线、当前仍由 degraded-all 应答的 domain 文件：`chat`、
  `conversations`、`knowledge`、`mcp`、`misc`、`plugin-install`、
  `plugins`（见附录 C）。下表按**当前注册表 status** 标注，不按 domain
  文件的自称状态标注；接线后须逐行翻转并重跑脚本（脚本按 status 动态
  判定，fixture 对 knowledge/chat 已做 real/degraded 自适应）。
- 前端生成 SDK（`dashboard/src/api/generated/openapi-v1/sdk.gen.ts`）
  334 个操作**全部已登记**（334/334），不存在未登记 404；未实现功能走
  degraded 空态/明确错误，而不是死按钮。
- MohoBot 专属页（bots/providers/tasks/persona 的 moho tab/data 的
  logs+sessions/welcome/settings 的 access 区）走 legacy `/api/*`
  （`dashboard/src/api/moho.ts`），是既有真实后端，下表标 `real (legacy)`；
  验收脚本只爬 `/api/v1`，legacy 面由既有 server 测试覆盖。

## 期望状态定义

| 期望 | 含义 | 验收判据 |
| --- | --- | --- |
| `real` | 真实现，数据落 MohoBot 后端 | 读 200 + ok envelope；写成功且可回读 |
| `real (legacy)` | 走 `/api/*` 既有实现 | 同上（envelope 为 `{ok,...}`） |
| `degraded` | 未实现但已登记 | 读：200 空态（列表为空、详情为 `{}`、binary 为空流）；写/流：409/501 + error envelope，页面显式报错，**绝不假成功** |
| `unsupported` | 明确不支持 | 写：409/501 + error envelope，页面显式报错 |
| `隐藏` | 前端不应出现入口（无侧边栏、重定向、孤儿组件、已移除 tab） | 导航不可达；直达 URL 应重定向到对应入口 |

脚本三分类判定（按注册表 status 动态分类，不硬编码路由清单）：
**真失败**（红）= 未登记 404、401/403、envelope 形状错误、5xx
（degraded/unsupported 明确 501 除外）、degraded 写 2xx 假成功、real
路由 2xx 但 payload 带 degraded/unsupported 标记、real 集合读
（无路径参数的 GET）不成功、任一 fixture 失败；
**可接受**（单独计数并逐条列出）= real 路由对合成/空请求的明确校验
拒绝（400/422 带校验信息）、合成 id 的实体 404、明确状态冲突 409，
以及 degraded 明确拒绝但 envelope 非标准（见附录 B 的 TOTP）；
**通过** = real 2xx、degraded 读空态、degraded 写/流明确 409/501。
防假绿：关键写路径有真实 payload fixture 必须走通成功路径（见附录 B），
real 集合读必须成功，且 real 成功率低于 35% 时脚本直接红。
confirmation 路由经 `POST /api/confirmations` nonce 链
（前端 `dashboard/src/api/http.ts` 对 v1 写请求自动补 nonce 重试一次）。

---

## 1. 总览 `/welcome`（WelcomePage + OverviewStatus）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 打开总览看运行状态/指标 | `GET /api/status`、`GET /api/metrics`（mohoApi） | real (legacy) | 状态卡有真实 bot/指标数据，不报错 |
| 侧边栏页脚版本号 | `commonStore.fetchAstrBotVersion()` → `GET /api/v1/stats/version` | real | 已接真接口，侧边栏挂载时拉一次并缓存，页脚显示 MohoBot 版本 |
| 总览统计区（AstrBot 形状） | `GET /api/v1/stats` | real | bots/online/sessions/metrics 有值 |
| 启动时长/存储/token 统计 | `GET /api/v1/stats/start-time`、`/stats/storage`、`/stats/provider-tokens` | real | 真实进程启动时间、data 目录占用、UsageRecorder 聚合 |
| 更新日志/首启提示 | `GET /api/v1/changelogs`、`GET /api/v1/changelogs/{version}`、`GET /api/v1/stats/first-notice` | degraded | 空列表/空对象，弹窗不出现或为空 |
| 检查更新/升级 | `GET /api/v1/updates/check`、`/updates/releases`、`POST /api/v1/updates/core`、`/updates/dashboard`、`GET /api/v1/updates/progress/{task_id}` | degraded | 读为空态；升级写 409 显式失败（联网升级不在范围，见 ASTRBOT_PARITY） |
| 平台页入口 | 侧边栏 `/platforms`（PlatformPage） | real (legacy) | 侧边栏第二入口；旧 `/bots` 路由保留但无导航（见 §2） |

## 2. 平台/机器人 `/platforms`（PlatformPage；旧 `/bots` 为 moho BotsPage）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 机器人列表/刷新 | `GET /api/bots` | real (legacy) | Discord bot 真实列表 |
| 查看网关状态 | `GET /api/bots/{botId}/gateway` | real (legacy) | connected/reconnects 真实 |
| 查看 bot 插件 | `GET /api/bots/{botId}/plugins` | real (legacy) | 本地插件列表 |
| 重载插件 | `POST /api/bots/{botId}/plugins/{pluginId}/reload`（confirmation） | real (legacy) | 输入「确认」后真重载 |
| 重启 bot | `POST /api/bots/{botId}/restart`（confirmation） | real (legacy) | 真重启该 bot |
| Discord 服务器清单/规划 | `GET /api/guild/inventory`、`POST /api/guild/plan` | real (legacy) | 清单/规划为真实数据；apply 不在此页暴露 |
| AstrBot 形状 bot 列表/详情/统计/类型/测试/重启 | `GET /api/v1/bots`、`/bots/by-id`、`/bots/{bot_id}`、`/bots/stats`、`GET /api/v1/bot-types`、`POST /api/v1/bots/test`、`/bots/{bot_id}/test`、`/bots/{bot_id}/restart` | real | 仅 discord 一种类型；test 报真实网关状态；restart 经 bot-control facade 真重启 |
| AstrBot 平台启停 | `PATCH /api/v1/bots/enabled`、`/bots/{bot_id}/enabled` | degraded（半真实） | 启用（运行中 no-op / 已停止经 restart 拉起）真成功，脚本 fixture 断言；停用无 stop 能力明确 409。路由 status 仍标 degraded，待停用能力补齐后翻 real |
| AstrBot 平台新建/编辑/删除/注册 | `POST/PUT/DELETE /api/v1/bots*`、`POST /api/v1/bot-types/{bot_type}/registration` | degraded（UI 隐藏） | `components/platform/*` 为孤儿组件、无入口；直调 API 写 409，不假成功。bot 配置仍走文件 |
| 旧 `/bots`、`/models` 路由 | moho BotsPage / ModelsPage | 隐藏 | 无侧边栏入口；直达可用 legacy 面，不应新增导航 |

## 3. 模型提供商 `/providers`（moho ProviderPage）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 提供商列表/刷新 | `GET /api/providers` | real (legacy) | bot 配置投影的真实 provider/model（密钥不外显） |
| 探测 | `POST /api/providers/{providerId}/probe` | real (legacy) | 真实健康探测结果 |
| 任务路由展示 | 列表响应内 `taskRoutes` | real (legacy) | 只读展示 |
| AstrBot 形状列表/详情/测试 | `GET /api/v1/providers`、`/providers/by-id`、`/providers/{provider_id}`、`POST /api/v1/providers/test`、`/providers/{provider_id}/test` | real | 配置文件 provider 与 bot 投影合并；test 真调上游 `/models`，失败显式报 error 不假 ok |
| provider schema/来源列表/来源模型 | `GET /api/v1/providers/schema`、`GET /api/v1/provider-sources*`、`GET /api/v1/provider-sources/models`、`/{source_id}/models` | real | schema 为真实模板；models 真调来源 `api_base`，上游失败 502 显式错误（验收脚本以合成 source 走实体 404，避免依赖网络） |
| embedding 维度 | `POST /api/v1/providers/embedding-dimension`、`/{provider_id}/embedding-dimension`；`GET` 同路径 | real / degraded | POST 真测向量维度；bot 投影 provider 无 endpoint/key 明确 422；GET 为 legacy degraded 别名空态 |
| 新建/编辑/删除/启停 provider 与来源（chat/config 弹窗可达） | `POST/PUT/DELETE /api/v1/providers*`、`PATCH /api/v1/providers/enabled`、`POST/PUT/DELETE /api/v1/provider-sources*` | real | 落盘 `data/config.json` 并发布；密钥只收 env 占位（`env:VAR`/`${VAR}`），明文 key 400 拒绝、读回脱敏；删来源级联删其 provider；bot 投影 provider 删除明确 422 说明归属 |
| provider 启停旧别名 | `POST /api/v1/providers/enabled` | unsupported | legacy 别名 409 显式失败；前端应走 `PATCH` 真实现 |
| 模型健康/用量页 | 路由 `/models`（moho ModelsPage） | 隐藏 | 无侧边栏入口；直达可用 legacy `/api/models*`，不应新增导航 |

## 4. 扩展 `/extension`（plugins / mcp 两 tab）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 已装插件列表/详情 | `GET /api/v1/plugins`、`GET /api/v1/plugins/by-id`、`GET /api/v1/plugins/{plugin_id}` | degraded | 200 空列表/空详情，页面为空态不报错（本地插件真列表在 /bots 页 legacy 面；plugins domain 已写未接线，附录 C） |
| 插件启停/重载/卸载/更新/日志级别 | `PATCH /api/v1/plugins/enabled`、`POST /api/v1/plugins/reload`、`DELETE /api/v1/plugins/by-id`、`POST /api/v1/plugins/update` 等 | degraded | 写 409 显式失败，不假成功 |
| 插件配置查看/保存、配置文件 | `GET/PUT /api/v1/plugins/config`、`GET/POST/DELETE /api/v1/plugins/config-files` 等 | degraded | 读空态、写 409 |
| README/更新日志 | `GET /api/v1/plugins/readme`、`GET /api/v1/plugins/changelog`（binary） | degraded | 200 空流，弹窗为空不报错 |
| 插件市场/远程安装（github/git/url/上传）/校验仓库 | `GET /api/v1/plugins/market`、`POST /api/v1/plugins/install/*`、`POST /api/v1/plugins/validate/repo` | degraded | 市场空列表；安装写 409（远程安装不在范围） |
| 插件来源管理 | `GET/POST/PUT/DELETE /api/v1/plugin-sources*` | degraded | 读空态、写 409 |
| 失败插件列表/重载/卸载 | `GET /api/v1/plugins/failed`、`POST /api/v1/plugins/failed/{plugin_id}/reload` 等 | degraded | 空列表；写 409 |
| 插件页面/视图（侧边栏动态项、PluginViewFrame） | `GET /api/v1/plugins/views`、`/plugins/pages`、`/plugins/{plugin_id}/views/{view_name}` 等 | degraded | 空列表，侧边栏不出现插件页；直调读为空态 |
| 插件控制台日志 | `GET /api/v1/logs/history`、`GET /api/v1/logs/live`（sse） | real / degraded | 历史为真实 LogBuffer（已脱敏）；live 流 501 显式失败（ConsoleDisplayer 应显示断开而非假装连接） |
| MCP 服务器列表 | `GET /api/v1/mcp/servers` | degraded | 200 空列表（MohoBot MCP 真状态在 legacy `/api/mcp/*`，此页未接；mcp domain 已写未接线） |
| MCP 新建/编辑/删除/启停/测试 | `POST/PUT/DELETE /api/v1/mcp/servers*`、`PATCH .../enabled`、`POST .../test` | degraded | 写 409；test 为 read 风险但 degraded 空态，结果不可信 |
| 命令/工具面板（chat 输入框组件面板） | `GET /api/v1/commands`、`GET /api/v1/commands/conflicts`、`PATCH /api/v1/commands/{command_id}`、`GET /api/v1/tools`、`PATCH /api/v1/tools/{tool_id}/enabled|permission` | degraded | 列表空态；改名/启停/权限写 409 |
| Skills 列表/上传/启停/删除/文件 | `GET/POST /api/v1/skills*`（含 neo/*） | degraded | 读空态（persona 表单 skill 选择器为空）；写 409 |
| 组件 tab（AstrBot #plugin-components） | — | 隐藏 | 已移除，旧 hash 重定向到插件详情 |

## 5. 配置 `/config`（ConfigPage）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 配置档案列表/查看 | `GET /api/v1/config-profiles`、`GET /api/v1/config-profiles/{config_id}`、`GET /api/v1/config-profiles/schema` | real | 真实档案（含 default）与 schema/metadata，页面可渲染表单 |
| 配置档案新建/保存/重命名/删除 | `POST/PUT/PATCH/DELETE /api/v1/config-profiles*` | real | 真落盘可回读；重名 409、删 default 409、不存在 404 均显式 |
| 系统配置查看/保存 | `GET /api/v1/system-config`、`GET /api/v1/system-config/schema`、`GET /api/v1/system-config/runtime`、`PUT /api/v1/system-config` | real | AstrBot 形状 + metadata；部分更新合并保存、不拍平多 provider 路由；密钥不外显 |
| 会话映射（config-routes） | `GET/PUT /api/v1/config-routes`、`PUT/DELETE /api/v1/config-routes/{umo}` | degraded | 读空态、写 409 |
| 会话规则/分组/覆盖（SessionMappingsDialog 等） | `GET/POST /api/v1/sessions/rules*`、`GET/POST/PUT/DELETE /api/v1/session-groups*`、`GET /api/v1/sessions/overrides|senders|active-umos` | degraded | 读空态、写 409 |
| 配置表单内选择器（provider/persona/plugin/知识库/agent） | `GET /api/v1/providers/schema`、`/personas`、`/plugins`、`/knowledge-bases`、`/agent-configs`、`/agent-runtimes` | real / degraded | provider schema 与 persona 真实；plugin/知识库/agent 为空态，保存配置时注意空选择器不等于无配置 |
| Agent 配置新建/编辑/删除（ConfigItemRenderer） | `POST/PUT/DELETE /api/v1/agent-configs*` | degraded | 写 409 |
| T2I 模板（ConfigItemRenderer） | `GET/POST/PUT/DELETE /api/v1/t2i/templates*` | degraded | 读空态、写 409 |
| 测试配置（StandaloneChat） | chat 相关 v1（见 §10） | degraded | 发送 409 显式失败，不假装回复 |
| 旧路由 `/normal`、`/session-management` | 重定向 `/config`、`/config?scope=sessions` | 隐藏 | 直达应重定向，不出现独立页 |

## 6. 数据 `/data`（conversations / logs / sessions 三 tab）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 对话列表/筛选/详情 | `GET /api/v1/conversations`、`GET /api/v1/conversations/filter-options`、`GET /api/v1/conversations/{conversation_id}` | degraded | 200 空列表/空详情，页面为空态（Discord 会话真数据在 sessions tab legacy 面；conversations domain 已写未接线） |
| 对话改名/删/批量删/改消息/导出 | `PATCH/DELETE /api/v1/conversations*`、`POST /api/v1/conversations/batch-delete`、`PUT .../messages`、`POST /api/v1/conversations/export` | degraded | 写 409；export 为 read 风险空态，导出文件不可信 |
| 日志 tab 查看/刷新 | `GET /api/logs`（mohoApi） | real (legacy) | 真实日志 |
| 日志导出 NDJSON | 前端本地导出已加载日志 | real (legacy) | 导出内容与页面一致 |
| AstrBot 日志历史/导出/实时 | `GET /api/v1/logs/history`、`GET /api/v1/logs/export`、`GET /api/v1/logs/live` | real / degraded | 历史为真实 LogBuffer 条目；导出为真实诊断文本 binary 下载；live 501 显式失败（SSE transport 未落地） |
| Trace 历史/详情/设置 | `GET /api/v1/trace/history`、`GET /api/v1/trace/{trace_id}`、`GET/PUT /api/v1/trace/settings` | degraded（UI 隐藏） | TraceDisplayer 为孤儿组件无入口；直调读空态、写 409 |
| 会话 tab（会话/聊天记录/Discord 记录/审计） | `GET /api/ops/sessions`、`/api/ops/chat-log`、`/api/ops/discord-chat-log`、`/api/admin/audit`、`/api/social/disclosure-audit`、`/api/ops/operator-audit` | real (legacy) | 真实记录 |
| 删除会话 | `DELETE /api/ops/sessions/{sessionKey}` | real (legacy) | 真删除 |
| 旧路由 `/conversation`、`/console`、`/sessions` | 重定向到 data 对应 tab | 隐藏 | 直达应重定向 |

## 7. 人格 `/persona`（PersonaManager + moho 五 tab）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 人格列表/树 | `GET /api/v1/personas`、`GET /api/v1/personas/tree` | real | CharacterCatalog 真实列表，含文件夹层级 |
| 人格详情 | `GET /api/v1/personas/by-id?persona_id=`、`GET /api/v1/personas/{persona_id}` | real | 真实详情；不存在 id 返回 entity 404（非未登记） |
| 新建/导入人格 | `POST /api/v1/personas`（confirmation） | real | 落盘 character 文件，可回读；重复 409、prompt 过短等校验错误显式返回 |
| 编辑人格 | `PUT /api/v1/personas/by-id`、`PUT /api/v1/personas/{persona_id}`（confirmation） | real | 真更新，revision 变化 |
| 删除人格 | `DELETE /api/v1/personas/by-id`、`DELETE /api/v1/personas/{persona_id}` | real | 真删除；default 人格删除 409 显式失败 |
| 文件夹列表 | `GET /api/v1/persona-folders` | real | 真实文件夹（parent_id 过滤） |
| 文件夹新建/改名/删除、移动/排序 | `POST/PUT/DELETE /api/v1/persona-folders*`、`POST /api/v1/personas/move|reorder` | real | 真落盘；删文件夹把人格/子文件夹移回父级；reorder 原子校验，任一 item 不存在整批拒绝 |
| 世界 tab | `GET /api/world`、`/api/world/day-plan`、`/api/world/schedule`、`POST /api/world/tick|events`、`POST /api/world/schedule/{id}/trust` | real (legacy) | 真实世界状态与推进 |
| 设备 tab | `GET /api/device`、`POST /api/device/transition` | real (legacy) | 真实设备状态迁移 |
| 好感度 tab | `GET /api/affinity`、`POST /api/affinity/adjust`（confirmation） | real (legacy) | 真调整 |
| 记忆 tab | `GET /api/memory`、`GET/DELETE /api/memory/{key}` | real (legacy) | 真实记忆条目 |
| 黑话 tab | `GET /api/memory/jargon`（及 approve/reject legacy） | real (legacy) | 真实黑话列表 |
| 旧路由 `/world`、`/device`、`/affinity`、`/memory`、`/jargon` | 重定向到 persona 对应 tab | 隐藏 | 直达应重定向 |

## 8. 知识库 `/knowledge-base`（KBList / KBDetail / DocumentDetail）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 知识库列表/详情/统计 | `GET /api/v1/knowledge-bases`、`GET /api/v1/knowledge-bases/{kb_id}`、`GET .../stats` | degraded | 200 空列表/空详情（knowledge domain 已写未接线，附录 C；真数据在 legacy `/api/knowledge-bases*`，此页未接） |
| 新建/编辑/删除知识库 | `POST/PUT/DELETE /api/v1/knowledge-bases*` | degraded | 写 409 显式失败；脚本 fixture 带真实 payload 断言明确拒绝，接线后自动改为断言创建成功 |
| 文档列表/详情 | `GET .../documents`、`GET .../documents/{document_id}` | degraded | 空态 |
| 上传/导入文档（文件/URL）、删文档 | `POST .../documents`（multipart）、`POST .../documents/import|import-url`、`DELETE .../documents/{document_id}` | degraded | 写 409（含 multipart digest confirmation 链） |
| 分块列表/删分块 | `GET .../chunks`、`DELETE .../chunks/{chunk_id}` | degraded | 空列表；删 409 |
| 检索测试 | `POST .../retrieve` | degraded | read 风险空态，结果为空不可信 |
| 任务进度 | `GET /api/v1/knowledge-bases/tasks/{task_id}` | degraded | 空对象 |
| embedding provider 选择器 | `providerApi.listByProviderType` → `GET /api/v1/providers` | real | 列表真实（含来源/schema） |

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
| 会话列表/新建/打开/改名/删除/批量删 | `GET/POST/PATCH/DELETE /api/v1/chat/sessions*`、`POST /api/v1/chat/sessions/batch-delete`、`GET /api/v1/chat/sessions/new` | degraded | 读空列表、写 409；页面为空态，不能新建会话属已知降级（chat domain 已写未接线；脚本 fixture 断言明确空态/拒绝，接线后自动断言真创建） |
| 发送消息（SSE）/停止/续流 | `POST /api/v1/chat`（sse）、`POST /api/v1/chat/sessions/{id}/stop`、`GET /api/v1/chat/runs/{run_id}/stream` | degraded | 409 error envelope 显式失败，不假装流式回复 |
| WebSocket 连接 | `GET /api/v1/chat/ws`、`GET /api/v1/unified-chat/ws`、`GET /api/v1/live-chat/ws` | degraded | upgrade 拒绝 501 + error envelope；前端应显示断开 |
| 消息编辑/重新生成 | `PATCH /api/v1/chat/sessions/{id}/messages/{mid}`、`POST .../regenerate` | degraded | 写 409 |
| 线程（thread）新建/查看/删除/发消息 | `POST/GET/DELETE /api/v1/chat/threads*`、`POST /api/v1/chat/threads/{id}/messages`（sse） | degraded | 读空态、写/流 409 |
| 项目列表/新建/编辑/删除/会话归属 | `GET/POST/PATCH/DELETE /api/v1/chat/projects*` | degraded | 读空态、写 409 |
| 项目工作区文件浏览/查看/下载 | `GET /api/v1/chat/projects/{id}/workspace/files|file|file/download` | degraded | 列表空态、binary 空流 |
| 附件上传（单传/分片）/按名读取/内容/删除 | `POST /api/v1/files`、`POST /api/v1/file`、`POST /api/v1/files/upload/init|chunk|complete|abort|status`、`GET /api/v1/file`、`GET /api/v1/files/content`、`GET /api/v1/files/{attachment_id}`、`GET .../content`、`DELETE /api/v1/files/{attachment_id}` | real | 真落盘可回读（单传与分片 round-trip 均有 fixture）；穿越名/超限/类型不符显式拒绝；token 下载 `GET /api/v1/files/tokens/{file_token}` 仅认已铸 token，合成 token entity 404 |
| 语音转写 | `POST /api/v1/chat/transcriptions`（multipart） | degraded | 409 显式失败 |
| 模型/provider 选择与配置弹窗 | `GET /api/v1/providers`、provider CRUD（见 §3） | real | 选择列表与配置增删改均真实 |
| 聊天配置/视图/workbench | `GET /api/v1/chat/configs`、`GET /api/v1/chat/views/{view_id}`、`GET /api/v1/chat/workbench/views*`、`POST .../actions` | degraded | 读空态、写 409 |
| IM 机器人/消息 | `GET /api/v1/im/bots`、`POST /api/v1/im/messages` | degraded | 读空态、写 409 |
| `/chatbox` 独立聊天页 | 同 chat v1 | degraded（隐藏） | 无侧边栏入口；直达同上降级 |
| `/debug` | 重定向 `/chat` | 隐藏 | 直达应重定向 |

## 11. 设置 `/settings`（侧边栏页脚入口，七 section）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 通用/安全 section 系统配置查看保存 | `GET/PUT /api/v1/system-config` | real | 真实配置查看与合并保存（见 §5） |
| 临时存储清理 | `GET /api/v1/stats/storage`、`POST /api/v1/stats/storage/cleanup` | real | 存储数为真实占用；清理只删白名单类别（logs/cache/traces）并报真实 removed_bytes，fixture 断言文件真删 |
| 外观（主题/聊天导航） | 本地 customizer store | real（本地） | 纯前端偏好，刷新后保留 |
| 备份列表/新建/进度/下载/校验/导入/删除/重命名/上传 | `GET/POST/DELETE/PATCH /api/v1/backups*`、`POST /api/v1/backups/upload*`（multipart） | degraded | 列表空态、下载 binary 空流、写 409 |
| 日志导出（诊断） | `GET /api/v1/logs/export` | real | 真实诊断文本 binary 下载，不产生假文件 |
| 重启 | `POST /api/v1/system/restart`（confirmation） | degraded | 409 显式失败；前端 legacy 回退 `/api/stat/restart-core` 无 route policy（403），Web 端重启当前不可用，仅桌面 bridge 可重启；不假装重启 |
| 访问控制：用户列表/新建/编辑/改密 | `GET/POST/PATCH /api/admin/users*`、`POST /api/admin/users/{id}/password` | real (legacy) | 真实账号管理（confirmation 链） |
| 访问控制：会话/临时令牌 | `GET /api/auth/sessions`、`DELETE /api/auth/sessions/{id}`、`GET /api/auth/temporary-tokens` | real (legacy) | 真实会话/令牌列表与撤销 |
| OpenAPI/API Key 列表/新建/撤销/删除 | `GET/POST/DELETE /api/v1/api-keys*`、`POST /api/v1/api-keys/{key_id}/revoke` | real | 新建只显示一次明文、列表脱敏、只存 hash；撤销后 key 立即不可认证（fixture 断言） |
| 资源 section 外链/动作 | 本地 resourceItems | real（本地） | 仅前端动作；涉及更新/代理测速的 v1（`POST /api/v1/stats/ghproxy|pypi-index/*`、`POST /api/v1/pip/install`）为 degraded 空态/409 |
| 旧路由 `/users`、`/system` | 重定向 `/settings#access`、`/settings#system-config` | 隐藏 | 直达应重定向 |

## 12. 认证 `/auth/login`、`/auth/setup`（+ 顶栏账号菜单）

| 动作 | 前端调用 | 期望 | 验收要点 |
| --- | --- | --- | --- |
| 打开登录页查 setup 状态 | `GET /api/v1/auth/setup-status`（public） | real | 真实 `initialized`/`setup_required`/`users` |
| 登录 | `POST /api/v1/auth/login`（public，前端 auth store 无 legacy 回退） | real | 真签发 session token；错密码 401 不泄露账户存在性，重复失败锁定 409 |
| 首次 setup | `POST /api/v1/auth/setup`（public，无回退） | real | 建首个管理员并一次性返回 session + master token；已初始化重复 setup 409 `already_initialized`（预置 master token 的部署天然关闭 setup） |
| 当前用户 | `GET /api/v1/auth/me` | real | username/role/permissions 真实 |
| 顶栏改账号（用户名/密码） | `GET/PATCH/PUT /api/v1/auth/account` | real | 验当前密码后改名/改密，旧 session 全撤销需重登；空 body 校验 400 |
| 登出 | `POST /api/v1/auth/logout`（无回退） | real | 真撤销服务端 session；脚本 fixture 与爬取末尾均断言登出后 `me` 401 |
| TOTP 设置/恢复 | `POST /api/v1/auth/totp/setup|recovery`（public） | degraded（隐藏） | 无 UI 入口（不在范围）；直调 501 明确不支持。注意 envelope 非标准：501 但 body 为 ok envelope 包 degraded 标记，脚本计可接受并 warning，待 account 域改 error envelope |
| Webhook 平台回调 | `GET/POST /api/v1/webhooks/platforms/{webhook_uuid}`（public） | degraded（隐藏） | 无 UI；读空态、写 409，不处理真实回调 |
| 登录成功后跳转 | auth store / LoginPage：onboarding 完成跳 `/dashboard/default`，否则 `/welcome` | 隐藏（路由不存在） | 路由表无 `/dashboard/default` 且无 catch-all，onboarding 已完成时登录会跳空白页；应改为 `/welcome`，属前端遗留 |
| 未登录访问受保护页 | 路由守卫 → `/auth/login` | real（前端） | 无 token 直达 /welcome 等应跳登录；API 匿名 session 路由 401 envelope |

---

## 附录 A：注册表按域计数（当前分发面）

| 域前缀 | 路由数 | real | degraded | unsupported |
| --- | ---: | ---: | ---: | ---: |
| agent-configs / agent-runtimes | 6 | 0 | 6 | 0 |
| api-keys | 4 | 4 | 0 | 0 |
| auth | 10 | 8 | 2 | 0 |
| backups | 14 | 0 | 14 | 0 |
| bot-types / bots | 16 | 8 | 8 | 0 |
| changelogs | 2 | 0 | 2 | 0 |
| chat / live-chat / unified-chat / im | 38 | 0 | 38 | 0 |
| commands / tools | 6 | 0 | 6 | 0 |
| config-profiles / config-routes / system-config | 15 | 11 | 4 | 0 |
| conversations / session-groups / sessions | 18 | 0 | 18 | 0 |
| cron | 5 | 0 | 5 | 0 |
| file / files | 13 | 13 | 0 | 0 |
| knowledge-bases | 16 | 0 | 16 | 0 |
| logs / trace | 7 | 2 | 5 | 0 |
| mcp | 11 | 0 | 11 | 0 |
| persona-folders / personas | 15 | 15 | 0 | 0 |
| pip / updates / stats / system | 19 | 7 | 12 | 0 |
| plugin-sources / plugins / skills | 84 | 0 | 84 | 0 |
| provider-sources / providers | 31 | 29 | 1 | 1 |
| t2i | 8 | 0 | 8 | 0 |
| webhooks | 2 | 0 | 2 | 0 |
| **合计** | **340** | **97** | **242** | **1** |

real 的 97 条分布：providers/provider-sources 29、personas/persona-folders
15、files/file 13、config（profiles+system）11、auth 8、bots/bot-types 8、
stats 7、api-keys 4、logs 2。逐条清单以
`node scripts/acceptance-check.mjs --json --verbose` 为准，不在此手抄。

## 附录 B：验收脚本当前运行结果（2026-12-12，基线同上）

`node scripts/acceptance-check.mjs`（临时 rootDir + MemoryStorage +
真实首启 setup + bootstrap admin + 无网络 provider 投影/env 占位密钥，
退出码 0）：

- registry 340（real 97 / degraded 242 / unsupported 1）；
  SDK 覆盖 334/334；侧边栏 9 入口齐全；
  probe：未知 v1 路由 envelope 404 ✓、匿名 session 路由 envelope 401 ✓、
  爬取登出真撤销 bootstrap session ✓。
- fixture **16/16 通过**：auth setup+bootstrap、auth 登录+登出撤销、
  personas 建/改、persona-folders 建、provider-sources 建（env 占位密钥
  不外泄）、providers 建、config-profiles 建、files 单传、files 分片
  round-trip、bots enabled、bots restart（facade）、stats cleanup 真删、
  api-keys 建+撤销后不可认证、knowledge-base 建（degraded 明确 409）、
  chat session 建（degraded 空态）、logs history/export。
- 爬取 340 条：**通过 330，可接受 10，真失败 0**；real 路由
  89/97 成功、8 条可接受拒绝。HTTP 分布 200×188、201×9、400×2、
  404×3、409×130、422×2、501×6。无未登记 404、无 401/403、
  无 envelope 形状错误、无 5xx。
- 可接受 10 条（逐条列出，不静默）：

  | 类别 | 路由 | 行为 |
  | --- | --- | --- |
  | validation-rejected | `PATCH/PUT /api/v1/auth/account` | 空 body 400「current password is required」 |
  | validation-rejected | `POST /api/v1/providers/embedding-dimension`、`/{provider_id}/embedding-dimension` | 投影 provider 422 明确说明不可测（避免依赖上游网络） |
  | conflict-explicit | `POST /api/v1/auth/setup` | 已初始化 409 `already_initialized` |
  | entity-404 | `GET /api/v1/files/tokens/{file_token}` | 合成 token 404「file not found」 |
  | entity-404 | `GET /api/v1/provider-sources/models`、`/{source_id}/models` | 合成 source 404（真 source 会打上游网络，验收不依赖） |
  | degraded-explicit-nonstandard-envelope | `POST /api/v1/auth/totp/setup|recovery` | 501 明确不支持，但 ok envelope 包 degraded 标记而非 error envelope（warning，待 account 域修复） |

- 上一版的 8 条 legacy 假成功（stats cleanup、personas move/reorder、
  persona-folders 建/改/删、provider-sources 删、auth logout）已全部被
  真实现取代，脚本不再有假成功红灯。

## 附录 C：已实现未接线 domain 与集成前置

以下文件在仓库中存在且多有单测，但**不在 barrel 分发面内**，
其路由当前仍按 degraded 应答（上表已按此标注）：

| 文件 | 自称状态（静态提取） | 当前注册表面 |
| --- | --- | --- |
| `domains/chat.ts`（+chat-store） | real 4 / degraded 13 | chat 前缀 38 条全 degraded |
| `domains/conversations.ts` | real 4 | conversations 前缀全 degraded |
| `domains/knowledge.ts` | real 3 / degraded 6 | knowledge-bases 16 条全 degraded |
| `domains/mcp.ts` | real 8 / degraded 3 | mcp 11 条全 degraded |
| `domains/misc.ts` | real 5 | 对应前缀仍 degraded |
| `domains/plugin-install.ts` | real 11 / degraded 5 | plugins 前缀全 degraded |
| `domains/plugins.ts` | real 18 / degraded 26 | plugins/plugin-sources/skills 84 条全 degraded |

接线时至少要处理：① 从 degraded-all 删除被接管条目并重跑
`gen-degraded-all.mjs`（棘轮只许缩小，当前 243）；
② 重跑 `gen-domain-barrel.mjs` 与 `gen-openapi.mjs` 并确认 `--check`；
③ 生产装配（`src/index.ts`）注入各 domain 需要的 facade/store
（chat runner、knowledge store、mcp manager、plugin runtime 等）；
④ 接线后逐行翻转本矩阵期望并重跑验收脚本——脚本按 status 动态判定，
knowledge/chat fixture 会自动从「断言明确拒绝」翻为「断言真创建」，
但新 real 写的成功路径仍需补 fixture/爬取 payload，不能只靠
可接受校验拒绝凑绿（real 成功率 35% 护栏会拦）。
另有三处已知小疵（不阻塞验收，见正文）：TOTP 501 envelope 非标准、
bots enabled 路由 status 标 degraded 但启用方向已真实、
登录后跳不存在的 `/dashboard/default`（onboarding 完成时）。

## 维护约定

- 新增/接线 domain、改 route status、改侧边栏或路由时，同步改本表
  对应行与附录 A/B 数字；数字以 `node scripts/acceptance-check.mjs`
  输出为准，不手算。
- degraded 写假成功是红线：新路由要么 real 落盘，要么 409/501
  显式错误；脚本的 degraded-fake-success 断言不许加白名单绕过。
  可接受拒绝必须逐条出现在脚本汇总里；新增可接受类别或放宽判定
  前先补 fixture 证明成功路径。
- 页面级点击验收（Playwright）未做：浏览器下载体积大且当前
  /data 空间紧张，先以 API 层爬取 + 本矩阵人工对照为准；
  待 real 面扩大后再评估补浏览器 E2E。
