# AstrBot parity 现状（Discord 精简版）

> **历史文档（2026-12-19 起）**：moa 已改名并自研 dashboard（学 AOSP
> SystemUI），旧 AstrBot 移植版前端已删除，moa 不再跟踪 AstrBot 后续
> 版本。本文保留为 2026-12-13 对照批的记录，不再更新 parity；现行
> 设计与兼容面说明见 `docs/SYSTEMUI_DESIGN.md`，来源与许可见根
> `README.md`。

核对日期：2026-12-13（docs-final2 终刷），最终基线提交 `b7b5108`。
数字为该基线实测（三个 gen `--check` + `gen-openapi.mjs` 的
`collectV1Routes` 静态提取逐域实算 + `degraded-ratchet.json` +
acceptance 爬虫 421 路由复跑 PASS；后端 vitest 全量与
`dashboard:test` 未在本包复跑，见文末验收）；并行包落地后数字会变，
更新时请连同基线 commit 一起改。
历史基线：363 路由 / 棘轮 44（`8bfaeb9`，2026-12-12 docs-final）→
392 路由 / 棘轮 40（acceptance-final）→ 421 路由 / 棘轮 31
（`f811940`，docs-refresh2）→ 421 路由 / 棘轮 8（acceptance-fix）→
421 路由 / 棘轮 6（本最终基线）；
棘轮历史峰值 322（框架期）→ 243（integration wire 1）→ 140 → 133 →
… → 31 → 8 → 6。
本文数字均按该提交的代码逐项核对；与代码不一致时以代码为准，并请顺手修本文。
**2026-12-13 诚实化修订（fix/registry-honesty，基线 `9b4a236` 之上）**：
复审发现 real 标签注水 12 条——plugins/market×2、plugin-sources 列表
（恒空目录）、agent-configs×6（无子 Agent 执行器）、updates/core+
dashboard 与 system/restart（opt-in 默认关）——已改标 degraded，
注册表变为 **421 = real 403 / degraded 18 / unsupported 0**，棘轮
6→18（只许因诚实改标增长，此后只许缩小；见 registry.ts 的 status
语义）。acceptance 护栏同步收紧：real 成功须严格过半（>50%，原
35% 与注释矛盾），报告明示 real 成功率；本包实测见提交说明。
下文 b7b5108 基线数字（415/6、棘轮 6、acceptance 205/415=49.4%）
为历史快照，已被本修订取代，集成时连同基线 commit 一并刷新。
**2026-12-13 AstrBot 4.28 对照批**（参照实例 4.28.0-beta.1，见下节）：
补齐参照系独有 8 操作（subagents×3、sessions×3、plugins page
assets×2），注册表变为 **430 = real 410 / degraded 20 /
unsupported 0**（棘轮 18→20：subagents/config GET/PUT 无子 Agent
执行器，诚实 degraded）；参照系 308 操作登记面缺失清零
（308/308，其中 degraded 登记含 subagents/config×2 与既有
market/agent-configs 等）。形状兼容：bots `enable` 别名、knowledge
`documents[]`/`urls[]`/`threshold`、chat 字符串 message /
`conversation_id` / `config_id`·`config_name` / `platform_id` /
`username` / `enable_streaming:false` JSON；`docs/openapi.yaml` v1 段
带 requestBody/query/确认头与 `{status,data}` envelope schema。
前端补入口：侧边栏子代理管理 `/subagents`（config 面板 + Agent
配置）、数据页 trace tab `/data/trace`、会话页 UMO 会话 tab
（批量 provider/service）。commands/tools 仍无独立页面入口
（API real，前端有面无门，剩余项）。

**2026-12-13 页面级对照第二轮**（参照真 AstrBot **4.28.0-beta.1**
Dashboard 逐页对照，导航/布局/tab/表单面；参照实例仅作页面形态
参照，移植基线仍未知，见下节）：页面 P0 六项已全部补齐——
①自定义规则独立页 `/session-management`（规则表、批量改
LLM/TTS/聊天模型、分组管理，接 sessions/rules/groups API，不再
重定向配置弹窗）；②数据→统计 tab `/data/statistics`（置首且为
默认 tab；概览卡、Token 窗口对比、平台/模型/会话排名、平均响应
与成功率、TPM 按窗口摊算；无按日消息序列与 TTFT 数据源，页面
诚实标注不编造）；③插件→管理行为 tab `/extension/components`
（指令表+函数工具表，权限/状态/启停接 commands/tools API，
commands/tools 有面无门就此清零；插件 tab 顺序对齐
插件/技能/MCP/管理行为）；④模型提供商五 tab（对话/语音转文字/
文字转语音/嵌入/重排序过滤双表，decision 归对话 tab）+ 20 家
厂商预设菜单（只填 id/provider/base_url 模板，不含 key）；
⑤导航对齐 AstrBot 单列顺序（欢迎→机器人→模型提供商→插件→
配置文件→知识库→人格设定→数据与日志→更多功能折叠组
[自定义规则/未来任务/子代理编排]→moa 独有组后置，独有
功能不删；文案欢迎/设置/Chat）；⑥欢迎页快速引导置顶（模型/
机器人完成态读真实 API，电脑访问权限只给入口不假装完成）、
指标降次区、资源区补齐（GitHub/文档/Issues）、首次提示弹窗接
`GET /api/v1/stats/first-notice`（仅未读提示文件存在时弹，
纯文本渲染）。第一轮（API 8 缺失清零、子代理入口、trace tab、
UMO tab）记录见上一段。剩余页面偏离均为 P1/P2 或有意偏离：
机器人页右栏自有卡与会话绑定位置、提供商双表 vs 主从布局、
配置文件分区顺序与代码编辑/测试抽屉、人格多 tab 与文件夹面、
数据多「会话」tab、未来任务 `/tasks?tab=cron` 入口、设置分区
集合（无独立网络分区、多访问控制）、Chat 工作台超前面、图标
风格（Lucide 线性 vs AstrBot 手绘填充）；详见下文「有意偏离」
与导航节。

目标：moa 控制台与 AstrBot **外观、交互、导航、路由、API 形状**尽量无差别；
后端只支持 Discord 平台（不做 QQ/OneBot/WebChat 平台适配）。
受控拒绝/degraded 现 20 条（棘轮，构成见文末与
`degraded-ratchet.json`）：plugin-sources×5、agent-configs×5 +
agent-runtimes×1 + subagents/config×2（无子 Agent 执行器）、
plugins/market×2（恒空目录）、updates/core+dashboard 与
system/restart（opt-in 默认关）、bot-types registration、pip 安装
——前端保留 AstrBot 入口，后端以 degraded 形式诚实降级
（明确错误或 degraded/applied 标记，不假装成功）。
ghproxy/pypi 测速已做真（只测量不落配置，moa 无 pip/ghproxy 消费者）。
主部署为本地常驻 Node 进程，Maritime 仅为兼容目标（Dockerfile/health/
chat/schedules 契约、DATA_DIR/SEED_DIR，见 DEPLOY.md）；confirmation 链保留，
前端对 v1 写请求自动补 nonce（见 ADMIN_API.md）。

## AstrBot 参考版本：移植基线未知；参照实例 4.28.0-beta.1（2026-12-13 对照）

两个版本概念不要混：

- **移植基线（未知）**：dashboard 源码与生成 client 于 2026-11-22 导入，
  当时未记录 AstrBot 版本/tag/commit，至今无法确证（查证过程见下）。
  在补录前，不要声称 dashboard 对齐某个具体 AstrBot 版本。
- **参照实例快照（已 pin）**：2026-12-13 以真 AstrBot **4.28.0-beta.1**
  实例导出的 openapi.json 为对照系做过一次差集审计
  （308 操作 / 225 路径，sha256
  `3eacafbc78453d88a2e135af8bb701e784444567b42b8854a4703f11f83e5b0b`；
  其 `info.version=1.0.0` 是 API 文档版本，不是产品版本）。
  审计时生成 client 334 操作覆盖参照系 300/308，参照系独有 8 个
  （subagents/config GET/PUT、subagents/available-tools、GET /sessions、
  PATCH sessions/provider、PATCH sessions/service、plugins page assets×2）
  ——本批已全部补齐登记，参照系登记面 308/308；client 独有 34 个
  （agent-configs/agent-runtimes、chat workbench views、plugins views、
  分片上传、trace history 等）。client 独有面说明移植基线不是 4.28
  的子集（基线更新/不同，或 spec 移植时被扩写），**不得**用 4.28
  openapi 当参照系删除 client 操作，也不得用它重新生成 client；
  4.28 只用于发现新面与核对共同面。参照实例的 response schema 全为
  空 `{}`，响应字段级真形无法由该快照证实，形状结论以 request
  schema 与语义为准。

查证过程（2026-12-13，包 W 复核，结论仍为未知）：

- `sdk.gen.ts` 自引入后从未改动：`git log --follow` 只有引入提交
  `aee5392`（2026-11-22，feat(dashboard): port AstrBot Vue dashboard,
  regenerate API client from OpenAPI）；提交信息只写来源仓库与
  AGPL-3.0，未记 AstrBot 版本/tag/commit，`dashboard/NOTICE` 同批
  引入、同样无版本。
- `sdk.gen.ts`/`types.gen.ts` 文件头只有
  `// This file is auto-generated by @hey-api/openapi-ts`，无输入
  spec 的版本或来源标注；仓库里也没有重新生成 openapi-v1 client
  的脚本（`dashboard/package.json` 的 `generate:api` 只生成
  `generated/moho`，输入是本仓库 `docs/openapi.yaml`），即生成它
  的 AstrBot OpenAPI 原件未入库。
- `dashboard/package.json` 的 `version: 0.1.0` 是 moa 自己的
  包版本；全仓 grep `astrbot.*version` 只有运行时版本接口字段
  （`astrbot_version` 等形状字段），无参考版本记录。
- 唯一可锚定的时间界：移植发生在 2026-11-22 或之前。仅凭日期
  反推 tag 不可靠（可能取自未发布的主干快照），故不猜版本。

## 导航与品牌

- 侧边栏对齐 AstrBot 4.28 单列顺序（第二轮）：主列无分组标题
  （welcome、platforms、providers、extension、config、
  knowledge-base、persona、data），其后「更多功能」折叠组
  （session-management、cron→/tasks?tab=cron、subagent→
  `/subagents`，插件页也落此组），moa 独有组后置
  （mohoHub `/moho`、mohoBots `/bots`、models `/models`）；
  设置固定底部，Chat 在顶栏/侧栏入口。
- moa 专属页并入 AstrBot 入口：世界/设备/好感度/记忆/黑话在
  `/persona/{world,device,affinity,memory,jargon}`（旧 `/world` 等路径重定向）；
  会话在 `/data/sessions`（含 UMO 会话 tab：统一会话列表 + 批量
  provider/service），日志在 `/data/logs`，trace 在 `/data/trace`，
  用户在 `/settings#access`（`/users` 重定向），调试 `/debug`→`/chat`，
  健康 `/health`→`/welcome`。`/tasks` 由 cron 入口指向。
- commands/tools 已有页面入口（第二轮）：插件→管理行为 tab
  `/extension/components`（指令/函数工具表 + 权限/启停），
  有面无门清零。
- 版本接口：`GET /api/v1/stats/version` 与 `/stats/versions` 为 real
  （返回 moa 自身版本）。

## 有意偏离（不改，勿当 bug 修）

以下与 AstrBot 的差异是刻意保留的安全/产品决策，前端已适配：

- **confirmation nonce**：impact/dangerous 写需先 409 拿 nonce 再带
  `x-admin-confirmation` 头重试（前端自动补）；AstrBot 无此链。
- **错误码体系**：moa 用 HTTP 状态 + `{status:"error",message,data}`
  envelope 表达 400/401/403/404/409/422 等，AstrBot 多为 200 +
  `status:"error"`；不为对齐而吞状态码。
- **TOTP 形状**：setup/recovery/登录第二因子为 moa 形状
  （RFC 6238 + 恢复码），与 AstrBot 字段不完全一致。
- **Python 插件市场不兼容**：AstrBot 插件为 Python，moa 是 Node，
  只有 Node 插件可安装；market 面恒空目录（degraded），不假装有市场。
- **201 创建码**：创建类操作可回 201 + 同 envelope，AstrBot 多回 200。
- **subagents/config degraded**：配置落盘并同步 agent-configs 记录，
  但无子 Agent 执行器消费，响应明示 `degraded/applied:false`。
- **per-session STT/TTS stored-only**：`PATCH /sessions/provider` 的
  speech_to_text/text_to_speech provider 与 `tts_enabled` 只落盘 +
  列表回读（capability 端点按请求传 provider_id）；chat provider 与
  session/LLM 开关真消费，响应 note 明示。
- **chat username 防冒充**：非 admin 只能声明自身为 username，
  声明他人 403；AstrBot 开放 API 语义不照搬。

## /api/v1 域实现清单（已全域接线）

全域接线已落地：生成 barrel `src/admin/v1/domains/index.ts` 注册全部
域文件；`degraded-all.ts` 兜底已清零（生成文件只剩空清单，0 条）。
legacy 形状兜底 `src/admin/astrbot-v1.ts` 已删除、legacy 域已清空
（`domains/legacy.ts` 注册 0 条；只剩域文件注释引用），旧 `/api`
迁移的 v1 侧已完成：moa 专属域 `/api/v1/moho/*` 74 条全 real
（旧后端路由本身一条未删，见下文退场标准）。最终基线 `b7b5108`
实测（gen 脚本静态提取逐域实算 + acceptance 爬虫 registry 段一致）：

- **注册表 421 条 = real 415 / degraded 6 / unsupported 0**
  （transport：json 389、sse 5、multipart 12、ws 3、binary 12；
  risk：read 193、reversible 44、impact 121、dangerous 63；
  327 条唯一 `/api/v1/*` 路径）。
- **SDK 差集零**：生成 client 334 个操作（249 条唯一路径）全部已登记
  （334/334，acceptance 爬虫 `sdk.missing=0`）；注册表比 SDK 多
  87 条 extra = moho/* 74 条 + 其余 13 条 moa 自有/别名路由
  （auth/me、auth/account×2、bots restart、chat/tts、
  knowledge-bases search/bindings×4、providers/enabled（real 别名，
  与 PATCH 共用启停 handler）、providers/default、
  providers/embedding-dimension (GET)、t2i/render）。
  `gen-degraded-all --check` 输出 `sdk=334 degraded=0 ratchet=6`：
  已无未实现 SDK 路由靠兜底登记，剩余 degraded 全部是域文件内显式标注。
- **棘轮 6**（`src/admin/v1/degraded-ratchet.json` count=6，
  expires 2027-01-31）= 全部 degraded 6 + unsupported 0，只许缩小
  （历史 322→6）。
- 三个生成脚本 `--check` 在本基线全绿（barrel / degraded / openapi，
  openapi v1 段 421 操作；`docs/openapi.yaml` 全 spec 538 操作 /
  433 路径 = 旧 `/api` 段 117 操作 / 106 路径 + v1 段 421 / 327），
  且已在 CI contracts job 阻塞；acceptance 爬虫本基线 PASS
  （failedRoutes=0，见文末验收）。

逐域（按路径首段实测，total = real/degraded/unsupported）：

| 域（路径首段） | total | real | degraded | unsupported | 备注 |
|---|---:|---:|---:|---:|---|
| plugins | 57 | 55 | 2 | 0 | 本地插件列表/详情/配置/上传+github/url/git 受控 clone（默认 disabled）安装、市场空集（无市场、AstrBot 插件为 Python 不兼容）、extensions×5（`registerHttpRoute`）、source 绑定、log-level 真生效，全 real |
| chat | 35 | 35 | 0 | 0 | 会话/threads/projects CRUD + 流式 runs + transcriptions/tts + chat/ws 真 WebSocket + workspace 文件 + views 快照与 views actions/outcome×2，全 real |
| skills | 24 | 24 | 0 | 0 | 本地 skill 包（SKILL.md/zip 上传、文件、启停、opt-in prompt 注入）+ Neo 9 条本地候选/发布流水线（手动提交/inbox sync、evaluate/promote/rollback 真落盘，无远程 Neo 源），全 real |
| knowledge-bases | 20 | 20 | 0 | 0 | CRUD/文档/chunks/import/retrieve/bindings 全 real；embedding chunk 向量索引+混合检索已 runtime 消费 |
| providers | 18 | 18 | 0 | 0 | 全 real；旧别名 `POST providers/enabled` 已翻 real（与 PATCH 共用启停 handler）。provider 类型 runtime 消费：chat/embedding/tts/stt/rerank/decision 均已接线（decision 为 opt-in message planner，probe 真发最小 decision 请求），无 stored-only 类型 |
| moho | 74 | 74 | 0 | 0 | moa 专属域（world/device/affinity/memory/jargon/models/users/sessions/tokens/audit/guild/tasks/config 发布/mcp policy·audit·call/extensions/debug capabilities 等），registry-only extra，旧 `/api` 对应面已全补齐（旧路由未删） |
| bots | 14 | 14 | 0 | 0 | Discord-only 平台/网关，写路径真落盘（停用单 bot 无 stop 能力，明确 409） |
| backups | 14 | 14 | 0 | 0 | 含分片上传/自动备份 |
| provider-sources | 14 | 14 | 0 | 0 | |
| stats | 12 | 12 | 0 | 0 | ghproxy/pypi test+speed×4 真探测（只测量、不落配置：无 pip/ghproxy 消费者） |
| files | 11 | 11 | 0 | 0 | 分片上传/文件 token；per-owner 与全局字节配额（默认 2GiB/8GiB，`MOHO_FILES_QUOTA_*_BYTES` 可调，超限 413） |
| mcp | 11 | 11 | 0 | 0 | servers CRUD/enable/disable live 生效（免重启）；ModelScope sync 真实现（调用方 token、SSRF 守卫、token 不落盘） |
| personas | 11 | 11 | 0 | 0 | |
| auth | 10 | 10 | 0 | 0 | TOTP setup/recovery real（RFC 6238 + 恢复码 + 登录第二因子） |
| t2i | 9 | 9 | 0 | 0 | 模板 CRUD + render 真渲染 |
| conversations | 8 | 8 | 0 | 0 | |
| config-profiles | 7 | 7 | 0 | 0 | |
| sessions | 9 | 9 | 0 | 0 | overrides/rules 已 runtime 消费；4.28 统一列表 + 批量 provider/service（chat provider 与 session/LLM 真消费，STT/TTS stored-only 明示） |
| subagents | 3 | 1 | 2 | 0 | available-tools 真目录 real；config GET/PUT 落盘+同步 agent-configs 但无执行器，degraded 明示 |
| agent-configs | 5 | 0 | 5 | 0 | 无子 Agent 执行器，诚实 degraded（诚实化修订） |
| cron | 5 | 5 | 0 | 0 | future task 背书 |
| updates | 5 | 3 | 2 | 0 | check/releases/progress real（本地版本/git）；core/dashboard 自更新 opt-in 受控、默认关，degraded（`MOHO_ALLOW_DASHBOARD_UPDATE=1` + confirmation + confirmed，走宿主机更新流） |
| plugin-sources | 5 | 0 | 5 | 0 | 列表恒空目录 + 写面 4 条 degraded（无市场/index 消费者，存了永不拉取=假状态，明确错误）；单插件更新源走 `POST plugins/{id}/source` 绑定（real）、update 真消费 |
| api-keys | 4 | 4 | 0 | 0 | |
| system-config | 4 | 4 | 0 | 0 | |
| config-routes | 4 | 4 | 0 | 0 | 路由配置已 runtime 消费（applied 明示） |
| session-groups | 4 | 4 | 0 | 0 | |
| trace | 4 | 4 | 0 | 0 | 请求链摘要 trace（独立 SQLite、保留期/级别设置，消息正文不落盘） |
| persona-folders | 4 | 4 | 0 | 0 | |
| logs | 3 | 3 | 0 | 0 | history/export/live(SSE) 全 real |
| commands | 3 | 3 | 0 | 0 | 命令列表/冲突/PATCH 真生效 |
| tools | 3 | 3 | 0 | 0 | 工具列表/enabled/permission PATCH 真生效 |
| bot-types | 2 | 1 | 1 | 0 | registration degraded（Discord 无扫码/设备码注册流；start/poll 409 带结构化指引，明文 token 400 拒绝不回显，token 走 env、创建走 POST /bots） |
| file | 2 | 2 | 0 | 0 | |
| im | 2 | 2 | 0 | 0 | `GET im/bots` 真列表；`POST im/messages` 经 Discord gateway 真投递（仅 Discord/文本 part，非 Discord 明确拒绝） |
| changelogs | 2 | 2 | 0 | 0 | |
| webhooks | 2 | 2 | 0 | 0 | webhook 平台回调真实现（bot 配置声明、HMAC 签名+时间戳校验） |
| agent-runtimes | 1 | 0 | 1 | 0 | 同上 |
| unified-chat | 1 | 1 | 0 | 0 | 与 chat/ws 同一真 WebSocket 通道 |
| live-chat | 1 | 1 | 0 | 0 | live-chat/ws 语音管线 real（utterance 缓冲 STT→pipeline→TTS，WS 101 真握手验证） |
| system | 1 | 0 | 1 | 0 | system/restart opt-in 受控、默认关，degraded（`MOHO_ALLOW_DASHBOARD_RESTART=1` + confirmation + confirmed） |
| pip | 1 | 0 | 1 | 0 | pip/install degraded（Node 无 Python 消费者，明确错误 + 替代路径） |

全 real 的域（路径首段）：除 plugin-sources（1/5）、bot-types（1/2）、
pip（0/1）外全部全 real——plugins、chat、skills、knowledge-bases、
providers、moho、bots、backups、provider-sources、stats、files、mcp、
personas、auth、t2i、conversations、config-profiles、sessions、
agent-configs、cron、updates、api-keys、system-config、config-routes、
session-groups、trace、persona-folders、logs、commands、tools、file、
im、changelogs、webhooks、agent-runtimes、unified-chat、live-chat、
system。
本轮后段翻 real 的面：skills/neo 9（本地候选/发布流水线）、TOTP
setup/recovery（RFC 6238 + 恢复码 + 登录第二因子）、plugins/
extensions 5（`registerHttpRoute`）、chat views actions/outcome 2、
updates/core+dashboard 与 system/restart（opt-in 受控）、
`POST providers/enabled` 别名、plugins/{id}/source 绑定、
plugins/install/git（受控 clone、默认 disabled）、live-chat/ws
（语音管线）；legacy `astrbot-v1.ts` 已删除、legacy 域清空。
更早已翻 real 的面：skills 本地包、trace、webhooks、chat WS
（chat/ws + unified-chat/ws）、TTS（chat/tts）、embedding（knowledge
chunk 向量索引+混合检索、embedding-dimension 真测）、decision
（opt-in planner）、ModelScope sync、im/messages 真投递、ghproxy/pypi
测速、plugins log-level、chat workspace/views 快照。

剩余 degraded 6 + unsupported 0 = 棘轮 6，全部有意诚实 degraded，
逐条处置如下（与 `degraded-ratchet.json` 逐条对应；均明确错误 +
替代路径，不假装成功）：

| 路由 | 卡点 / 替代路径 |
|---|---|
| `POST /api/v1/plugin-sources`、`PUT /api/v1/plugin-sources`、`DELETE /api/v1/plugin-sources/by-id`、`DELETE /api/v1/plugin-sources/{source_id}`（4，plugin-sources 写面） | 无插件市场/index 消费者，来源存了也不会被 fetch/check，不存假状态（读面为 real 空集）；单插件更新源走 `POST /api/v1/plugins/{plugin_id}/source` 绑定（real）、update 真消费 |
| `POST /api/v1/bot-types/{bot_type}/registration`（1） | Discord 无扫码/设备码注册流；start/poll 409 带结构化指引（Developer Portal 建应用、token 走 env、创建走 `POST /api/v1/bots`），明文 token 400 拒绝不回显 |
| `POST /api/v1/pip/install`（1） | moa 是 Node 运行时，无 Python/pip 消费者；依赖走 npm，明确错误说明 |

## 旧 /api（非 v1）退场标准

现状（最终基线 `b7b5108` 实测）：`src/admin/route-policy.ts` 手写
`BASE_ROUTE_POLICIES` 108 条旧 `/api/*` policy（展开为 112 个操作，
加不进 policy 的 bootstrap 5 条，旧面共 117 操作 / 106 路径，与
openapi.yaml 旧段一致；与从 v1 注册表派生的 421 条策略拼接；
逐条处置与前端调用面计数见 `docs/OLD_API_RETIREMENT.md`）。
v1 侧迁移已完成：moa 专属域 `/api/v1/moho/*` 74 条全 real，
C 类补面清零；前端残余旧调用只剩 SessionsPage `opsChatLogRead` 1 处
真调用（B 类）+ confirmation 发行（D 类保留例外），专属页其余已迁 v1
（grep `mohoApi.` 实测，见 OLD_API_RETIREMENT）。
`POST /api/confirmations` 仍是 confirmation nonce 的签发口（前端自动
补 nonce 与 API-key 通道都依赖它，见 ADMIN_API）。
但旧后端路由**一条未删**：删除门槛（无前端调用 + 有 v1 等价 +
确认无外部调用方 + policy/OpenAPI/契约同步）尚未满足。退场完成前
不要按「旧接口已删除」写文档。

退场标准（满足前不删旧接口）：

1. **冻结**：旧 `/api/*` 不再新增功能/字段；新功能一律进 `/api/v1` 注册表
   （或 moa 专属 v1 路径），旧接口只做 bugfix 与安全修复。
2. **专属页迁 v1**：每个 `views/moho/` 页面改走 v1（AstrBot 形状或
   `/api/v1/moho/*` 专属域）后，其旧接口才可进入删除候选；页面与接口同批迁移，
   不留双写。
3. **删除门槛**：某旧路由无前端调用（全仓 grep 无引用）、有 v1 等价物、
   且 route-policy/OpenAPI/契约测试同步移除后，才删除；一次删一个域。
4. **保留例外**：`POST /api/confirmations`、登录/setup 等 bootstrap 接口
   在 v1 等价物接线并验证前保留；删除时需前端 http 拦截器同步切换。

## 验收

- 每个导航入口点开不报错、无死按钮、无裸 JSON 倾倒。
- 前端调用的 `/api/v1/*` 无 404/403：必须有 real 实现或显式 degraded 空状态
  （SDK 差集零已保证登记面；acceptance 爬虫逐条验证行为面）。
- 最终基线 `b7b5108`（2026-12-13，docs-final2）实测：三个 gen
  `--check` 全绿（`sdk=334 degraded=0 ratchet=6`、barrel
  up to date、openapi v1 段 421 操作；全 spec 538 操作 / 433 路径）。
- acceptance 爬虫本基线复跑（421 路由）**PASS**：passed=209 /
  acceptable=212 / **failedRoutes=0，退出码 0**，payload fixtures
  22/22；real 415 条 success 205 / acceptable 210 / failed 0；
  WS 101×3（chat / unified-chat / live-chat 真握手验证）；
  HTTP 分布 101×3、200×187、201×15、400×78、403×1、404×108、
  409×24、422×5。历史：421 早期基线（`f811940`）爬虫曾
  passed=211 / acceptable=200 / failedRoutes=10，392 路由基线
  PASS（passed=210 / acceptable=182 / failed=0），均已过期。
- 后端 vitest 全量与 `dashboard:test` 未在本包复跑，不要把历史
  数字写成当前基线实测。历史：392 路由基线（acceptance-final，
  2026-12-12）vitest 217 文件 / 1858 用例全绿；`f811940` 基线
  `dashboard:test` 180/180；更早的 363 基线数字（vitest 1844
  用例 4 红、爬虫 failedRoutes=5）已过期，仅作历史。

## 未验证 / 待决策清单

- **docker build 未实测**：Dockerfile 只做静态核查，入口脚本只做临时
  目录模拟；镜像构建、空卷冷启动、旧卷升级、降权后 better-sqlite3
  加载、`/health` 探活待有余量的机器实测（见 DEPLOY.md §4）。
- **Maritime 平台待确认**：`maritime.json` 完整 schema
  （template/persona/env 键名与形状、port/health 声明方式）、
  micro-VM init 是否 honoured `ENTRYPOINT`、`/data` 卷初始属主、
  trusted-proxy 语义、2GB 基础规格内存与睡眠唤醒均未实测/待平台确认
  （见 DEPLOY.md §3–§4）。Maritime 是兼容目标，本地常驻为主部署。
- **PNG 光栅化决策**：t2i render 只出 SVG/HTML，`format=png` 明确
  422 拒绝（无 sharp/canvas/resvg/无头浏览器依赖，不造假 PNG）；
  是否引入光栅化依赖待决策。
- **AstrBot 移植基线未 pin（参照实例已 pin）**：基线仍未知，见上文；
  参照实例为 4.28.0-beta.1（2026-12-13 openapi 快照，sha256 见上文）。
  补录基线需移植者对照 AstrBot 仓库 tag 找源码一致的版本；
  在此之前新增 parity 结论一律标注对照的是参照实例还是生成 client 本身。
- **页面逐页对照第二轮已完成**（2026-12-13，参照 4.28.0-beta.1
  Dashboard）：页面 P0 六项修复记录见文首；剩余 P1/P2 偏离
  （主从布局、分区顺序、图标风格等）为已知差异，未排期。
- **人格 prompt 许可（待确认，未声明）**：种子人格有两份来源记录，
  两边都未声明许可——`data/prompts/` 14 个模板来自
  CarefreeSongs712/vc-character-prompt（commit `b932b68`，记录
  `data/admin/prompt-source-vc.json`）；`data/admin/prompt-source.json`
  记录的 hvnstd/moho-bot-prompt（commit `1725c09`）同样标注
  license 未声明。两份记录原文均为：keep imported prompt local
  unless permission is confirmed。本仓库不声称已获授权、也不把
  这批 prompt 标为任何开源许可；seed 只复制到 operator 自己的卷，
  不构成再授权，对外分发仓库/镜像前需向来源作者确认许可
  （见 DATA_DIR.md §7、README「预制提示词」）。
- **真实外部服务未实测**：Discord 真网关投递（im/messages、bots）、
  TTS/STT/embedding/decision/rerank 真 provider、ModelScope 真账号
  sync、ghproxy/pypi 真镜像站、插件 github/url 真远程安装与
  install/git 真实仓库 clone，均只有单元/contract 测试与注入
  seam，未在本基线用真实凭据/网络验收。
- **bridge multipart 上传 confirmation 限制**：前端自动补 nonce
  只能绑定 JSON object，FormData/二进制无法绑定
  （`dashboard/src/api/http.ts` `confirmationBody` 返回 null），
  multipart 上传类 confirmation 路由在浏览器侧不会自动补 nonce、
  会看到原始 409；服务端 multipart digest confirmation 链可用，
  待前端/bridge 侧解决。
- **master 不动**：本分支 push 已获用户批准；合并进 master 仍由
  用户/协调者决定。
