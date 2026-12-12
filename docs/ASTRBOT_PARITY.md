# AstrBot parity 现状（Discord 精简版）

核对日期：2026-12-13（docs-refresh2 终刷），基线提交 `f811940`。
数字为该基线实测（三个 gen `--check` + `gen-openapi.mjs` 的
`collectV1Routes` 静态提取 + `v1-contract.test.ts` pin + acceptance 爬虫
421 路由复跑 + `npm run dashboard:test` 复跑；后端 vitest 全量未在本包
复跑，见文末验收）；并行包落地后数字会变，更新时请连同基线 commit 一起改。
历史基线：363 路由 / 棘轮 44（`8bfaeb9`，2026-12-12 docs-final）→
392 路由 / 棘轮 40（acceptance-final）→ 421 路由 / 棘轮 31（本基线）；
棘轮历史峰值 322（框架期）→ 243（integration wire 1）→ 140 → 133 → … → 31。
本文数字均按该提交的代码逐项核对；与代码不一致时以代码为准，并请顺手修本文。

目标：MohoBot 控制台与 AstrBot **外观、交互、导航、路由、API 形状**尽量无差别；
后端只支持 Discord 平台（不做 QQ/OneBot/WebChat 平台适配）。
不在范围 / 受控拒绝：TOTP（cut feature，是否做待决策）、联网更新流
（core/dashboard 自更新）、pip 安装、进程内重启、Shipyard Neo skills、
插件 HTTP extension 路由、live-chat 实时语音、非 Discord 平台等——前端
保留 AstrBot 入口，后端以 degraded 形式诚实降级（读返回空状态或明确
错误、写返回显式错误，不假装成功），见下文棘轮 31 条逐条归类。
ghproxy/pypi 测速已做真（只测量不落配置，MohoBot 无 pip/ghproxy 消费者）。
主部署为本地常驻 Node 进程，Maritime 仅为兼容目标（Dockerfile/health/
chat/schedules 契约、DATA_DIR/SEED_DIR，见 DEPLOY.md）；confirmation 链保留，
前端对 v1 写请求自动补 nonce（见 ADMIN_API.md）。

## AstrBot 参考版本：未知（未 pin）

仓库里**没有**记录所移植 AstrBot 的版本号或提交：

- `dashboard/NOTICE` 只写明来源为 AstrBotDevs/AstrBot 仓库与 AGPL-3.0 许可，
  无版本/tag/commit。
- 生成 client `dashboard/src/api/generated/openapi-v1/`（@hey-api/openapi-ts 生成）
  头部只有生成器署名，无 AstrBot 版本；`docs/openapi.yaml` 的 `info.version`
  是 MohoBot 自己的 `1.0.0`。
- `dashboard/package.json` 的依赖版本是前端库版本，不能反推 AstrBot 版本。

因此当前只能以**生成 client 本身**作为事实上的参考面：它包含 334 个
method+path 操作、249 条唯一 `/api/v1/*` 路径（用
`scripts/gen-degraded-all.mjs` 的 `extractSdkRoutes` 对 `sdk.gen.ts` 实测）。
要 pin 版本，需由移植者补录：对照 AstrBot 仓库 tag，找 dashboard 源码与
OpenAPI 与本仓库副本一致的版本，把 tag/commit 写进 `dashboard/NOTICE`
与本文；在补录前，不要声称对齐某个具体 AstrBot 版本。

## 导航与品牌（已收口）

- 侧边栏已无独立 `MohoBot` 分组：`dashboard/src/layouts/full/vertical-sidebar/sidebarItem.ts`
  只有 AstrBot 的 system / extension 两组（welcome、platforms、providers、
  extension、config、data / persona、knowledge-base、cron→/tasks）。
- MohoBot 专属页并入 AstrBot 入口：世界/设备/好感度/记忆/黑话在
  `/persona/{world,device,affinity,memory,jargon}`（旧 `/world` 等路径重定向）；
  会话在 `/data/sessions`，日志在 `/data/logs`，用户在 `/settings#access`
  （`/users` 重定向），调试 `/debug`→`/chat`，健康 `/health`→`/welcome`。
  仍有无侧边栏入口的专属路由 `/bots`、`/models`、`/tasks`（cron 入口指向它）。
- 版本接口：`GET /api/v1/stats/version` 与 `/stats/versions` 为 real
  （返回 MohoBot 自身版本）。

## /api/v1 域实现清单（已全域接线）

全域接线已落地：生成 barrel `src/admin/v1/domains/index.ts` 注册全部
域文件；`degraded-all.ts` 兜底已清零（生成文件只剩空清单，0 条）。
legacy 形状兜底 `src/admin/astrbot-v1.ts` 已删除（legacy-cleanup 包，
`f811940`；只剩 `astrbot-v1.test.ts` 与域文件注释引用），旧 `/api`
迁移的 v1 侧已完成：MohoBot 专属域 `/api/v1/moho/*` 74 条全 real
（旧后端路由本身一条未删，见下文退场标准）。基线 `f811940` 实测
（gen 脚本静态提取 + acceptance 爬虫 registry 段一致）：

- **注册表 421 条 = real 390 / degraded 30 / unsupported 1**
  （transport：json 389、sse 5、multipart 12、ws 3、binary 12；
  risk：read 193、reversible 44、impact 121、dangerous 63；
  327 条唯一 `/api/v1/*` 路径）。
- **SDK 差集零**：生成 client 334 个操作（249 条唯一路径）全部已登记
  （334/334，acceptance 爬虫 `sdk.missing=0`）；注册表比 SDK 多
  87 条 extra = moho/* 74 条 + 其余 13 条 MohoBot 自有/别名路由
  （auth/me、auth/account×2、bots restart、chat/tts、
  knowledge-bases search/bindings×4、providers/enabled (unsupported)、
  providers/default、providers/embedding-dimension (GET)、t2i/render）。
  `gen-degraded-all --check` 输出 `sdk=334 degraded=0 ratchet=31`：
  已无未实现 SDK 路由靠兜底登记，剩余 degraded 全部是域文件内显式标注。
- **棘轮 31**（`src/admin/v1/degraded-ratchet.json` count=31，
  expires 2027-01-31）= 全部 degraded 30 + unsupported 1，只许缩小。
- 三个生成脚本 `--check` 在本基线全绿（barrel / degraded / openapi，
  openapi v1 段 421 操作；`docs/openapi.yaml` 全 spec 538 操作 /
  433 路径 = 旧 `/api` 段 117 操作 / 106 路径 + v1 段 421 / 327），
  且已在 CI contracts job 阻塞（但 acceptance 爬虫在本基线有 10 条
  真失败，见文末验收，contracts job 会因此红，待协调者收口）。

逐域（按路径首段实测，total = real/degraded/unsupported）：

| 域（路径首段） | total | real | degraded | unsupported | 备注 |
|---|---:|---:|---:|---:|---|
| plugins | 55 | 48 | 7 | 0 | 本地插件列表/详情/配置/上传+github/url 安装、市场空集（无市场、AstrBot 插件为 Python 不兼容）、log-level 真生效 real；extensions×5、install/git、source degraded |
| chat | 35 | 33 | 2 | 0 | 会话/threads/projects CRUD + 流式 runs + transcriptions/tts + chat/ws 真 WebSocket + workspace 文件 + views 快照 real；views actions×2 degraded（无 view-action 执行子系统） |
| skills | 24 | 15 | 9 | 0 | 本地 skill 包（SKILL.md/zip 上传、文件、启停、opt-in prompt 注入）real；Shipyard Neo candidates/releases 等 9 条 degraded（无对应子系统） |
| knowledge-bases | 20 | 20 | 0 | 0 | CRUD/文档/chunks/import/retrieve/bindings 全 real；embedding chunk 向量索引+混合检索已 runtime 消费 |
| providers | 18 | 17 | 0 | 1 | 全 real；唯一 unsupported 为旧别名 `POST providers/enabled`（走 PATCH 真实现）。provider 类型 runtime 消费：chat/embedding/tts/stt/rerank/decision 均已接线（decision 为 opt-in message planner，probe 真发最小 decision 请求），无 stored-only 类型 |
| moho | 74 | 74 | 0 | 0 | MohoBot 专属域（world/device/affinity/memory/jargon/models/users/sessions/tokens/audit/guild/tasks/config 发布/mcp policy·audit·call/extensions/debug capabilities 等），registry-only extra，旧 `/api` 对应面已全补齐（旧路由未删） |
| bots | 14 | 14 | 0 | 0 | Discord-only 平台/网关，写路径真落盘（停用单 bot 无 stop 能力，明确 409） |
| backups | 14 | 14 | 0 | 0 | 含分片上传/自动备份 |
| provider-sources | 14 | 14 | 0 | 0 | |
| stats | 12 | 12 | 0 | 0 | ghproxy/pypi test+speed×4 真探测（只测量、不落配置：无 pip/ghproxy 消费者） |
| files | 11 | 11 | 0 | 0 | 分片上传/文件 token；per-owner 与全局字节配额（默认 2GiB/8GiB，`MOHO_FILES_QUOTA_*_BYTES` 可调，超限 413） |
| mcp | 11 | 11 | 0 | 0 | servers CRUD/enable/disable live 生效（免重启）；ModelScope sync 真实现（调用方 token、SSRF 守卫、token 不落盘） |
| personas | 11 | 11 | 0 | 0 | |
| auth | 10 | 8 | 2 | 0 | TOTP setup/recovery degraded（cut feature，501 明示，是否做待决策） |
| t2i | 9 | 9 | 0 | 0 | 模板 CRUD + render 真渲染 |
| conversations | 8 | 8 | 0 | 0 | |
| config-profiles | 7 | 7 | 0 | 0 | |
| sessions | 6 | 6 | 0 | 0 | overrides/rules 已 runtime 消费 |
| agent-configs | 5 | 5 | 0 | 0 | |
| cron | 5 | 5 | 0 | 0 | future task 背书 |
| updates | 5 | 3 | 2 | 0 | check/releases/progress real（本地版本/git）；core/dashboard 自更新 degraded（走宿主机更新流） |
| plugin-sources | 5 | 1 | 4 | 0 | 读 real 空集；create/replace degraded（无市场/index 消费者，存了永不拉取=假状态），delete 对空集诚实 404；单插件更新源走 `POST plugins/{id}/source` 绑定、update 真消费 |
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
| agent-runtimes | 1 | 1 | 0 | 0 | |
| unified-chat | 1 | 1 | 0 | 0 | 与 chat/ws 同一真 WebSocket 通道 |
| live-chat / pip / system | 各 1 | 0 | 1 | 0 | live-chat/ws（无实时语音管线）、pip/install、system/restart degraded（不假装重启/安装） |

全 real 的域（路径首段）：moho、knowledge-bases、bots、backups、
provider-sources、stats、files、mcp、personas、t2i、conversations、
config-profiles、sessions、agent-configs、cron、api-keys、system-config、
config-routes、session-groups、trace、persona-folders、logs、commands、
tools、file、changelogs、webhooks、agent-runtimes、im、unified-chat。
本轮已翻 real 的面：skills 本地包、trace、webhooks、chat WS
（chat/ws + unified-chat/ws）、TTS（chat/tts）、embedding（knowledge
chunk 向量索引+混合检索、embedding-dimension 真测）、decision
（opt-in planner）、ModelScope sync、im/messages 真投递、ghproxy/pypi
测速、plugins log-level、chat workspace/views 快照。

剩余 degraded 30 + unsupported 1 = 棘轮 31，逐条处置类别如下
（与 `degraded-ratchet.json` 逐条对应；读返回空状态或明确错误、
写返回显式错误，不假装成功）：

**A. 无子系统 / 无对应物（17 条，有意诚实 degraded）**

| 路由 | 卡点 |
|---|---|
| `GET /api/v1/skills/neo/candidates`、`GET /api/v1/skills/neo/payload`、`GET /api/v1/skills/neo/releases`、`POST /api/v1/skills/neo/candidates/delete`、`POST /api/v1/skills/neo/evaluate`、`POST /api/v1/skills/neo/promote`、`POST /api/v1/skills/neo/releases/delete`、`POST /api/v1/skills/neo/rollback`、`POST /api/v1/skills/neo/sync`（9） | Shipyard Neo candidate/release 面无 MohoBot 对应子系统；本地 skill 包走 `/api/v1/skills` 真实现 |
| `GET/POST/PUT/PATCH/DELETE /api/v1/plugins/extensions/{plugin_path}`（5） | PluginContext 无 HTTP 路由注册表，插件不能注册 extension 路由 |
| `POST /api/v1/chat/views/{view_id}/actions`、`GET /api/v1/chat/views/{view_id}/actions/{interaction_id}`（2） | 无 view-action 执行子系统（PluginContext 无 action handler 注册表）；views 快照读已 real |
| `GET /api/v1/live-chat/ws`（1） | 无实时语音管线（流式 STT/TTS + VAD）；前端无代码打开它，501 明示 |

**B. 受控拒绝（11 条，安全/宿主边界或存了不被消费，不存假状态）**

| 路由 | 卡点 |
|---|---|
| `POST /api/v1/plugins/install/git`（1） | 克隆任意仓库绕过 zip 上限并引入 credential-helper/submodule SSRF 面；github/url archive-zip 安装已覆盖合法场景 |
| `POST /api/v1/plugins/{plugin_id}/source`、`POST /api/v1/plugin-sources`、`PUT /api/v1/plugin-sources`、`DELETE /api/v1/plugin-sources/by-id`、`DELETE /api/v1/plugin-sources/{source_id}`（5） | 无插件市场/抓取面，来源存了也不会被 fetch/check，不存假状态（读面为 real 空集） |
| `POST /api/v1/updates/core`、`POST /api/v1/updates/dashboard`（2） | 不在进程内自更新，走宿主机更新流（README「生产更新」）；check/releases/progress 已 real |
| `POST /api/v1/pip/install`（1） | MohoBot 是 Node 运行时，无 pip 消费者 |
| `POST /api/v1/system/restart`（1） | 重启由宿主进程管理，不盲目触发、不假装成功（409 明示） |
| `POST /api/v1/bot-types/{bot_type}/registration`（1） | Discord 无注册流，token 走配置文件/env（409 明示） |

**C. 待决策（3 条）**

| 路由 | 卡点 |
|---|---|
| `POST /api/v1/auth/totp/setup`、`POST /api/v1/auth/totp/recovery`（2） | TOTP 是 cut feature（无 UI 入口，直调 501 + `supported:false` 标记）；是否实现待用户决策，本基线未在做 |
| `POST /api/v1/providers/enabled`（1，unsupported） | 非 SDK 旧别名，前端只调 `PATCH /api/v1/providers/enabled`（real）；保留为显式 unsupported 而非静默 404，彻底删除需协调者 regen barrel/ratchet/openapi + 改 pin |

## 旧 /api（非 v1）退场标准

现状（基线 `f811940` 实测）：`src/admin/route-policy.ts` 手写
`BASE_ROUTE_POLICIES` 108 条旧 `/api/*` policy（展开为 112 个操作，
加不进 policy 的 bootstrap 5 条，旧面共 117 操作 / 106 路径，与
openapi.yaml 旧段一致；与从 v1 注册表派生的 421 条策略拼接；
逐条处置与前端调用面计数见 `docs/OLD_API_RETIREMENT.md`）。
v1 侧迁移已完成：MohoBot 专属域 `/api/v1/moho/*` 74 条全 real，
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
   （或 MohoBot 专属 v1 路径），旧接口只做 bugfix 与安全修复。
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
- 基线 `f811940`（2026-12-13）实测：`dashboard:test` 180/180 过；
  三个 gen `--check` 全绿（`sdk=334 degraded=0 ratchet=31`、barrel
  up to date、openapi v1 段 421 操作）；`v1-contract.test.ts` 4/4 过
  （pin：SDK 334、注册表 421、棘轮 31、extra 87 逐条清单）。
- acceptance 爬虫本基线复跑（421 路由）：passed=211 / acceptable=200 /
  **failedRoutes=10，退出码 1**，payload fixtures 21/21。10 条真失败：
  chat/ws 与 unified-chat/ws 真 WebSocket 升级回 101、爬虫按
  「real 无 ok envelope」误判（2）；moho memory expressions/semantic
  集合读需 `botId` query、爬虫未带（5）；moho mcp/audit、
  config/activation-receipts、debug/chat/capabilities 在爬虫宿主
  facade 未注入时 409 明示不可用、爬虫按集合读失败计（3）。
  即 392 路由基线的爬虫 PASS（passed=210 / acceptable=182 / failed=0）
  在 421 基线**尚未复现**，CI contracts job（含 acceptance，全部
  阻塞、无 continue-on-error）会因此红；收口需协调者改爬虫分类/
  fixture 或注入 facade，本包只改文档、不改代码。本地
  `npm run verify` 阻塞集 = typecheck + scan-secrets +
  dashboard:typecheck + dashboard:test + vitest 全量。
- 后端 vitest 全量：392 路由基线（acceptance-final，2026-12-12）
  217 文件 / 1858 用例全绿；421 基线未在本包复跑，不要把 1858
  写成当前基线实测。更早的 363 基线数字（vitest 1844 用例 4 红、
  爬虫 failedRoutes=5）已过期，仅作历史。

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
- **AstrBot 参考版本未 pin**：见上文「AstrBot 参考版本：未知」，
  需移植者对照 tag 补录到 `dashboard/NOTICE` 与本文。
- **人格 prompt 许可**：`data/prompts/` 14 个人格模板来自
  CarefreeSongs712/vc-character-prompt（commit `b932b68`），来源仓库
  未声明许可（记录原文：keep imported prompt local unless permission
  is confirmed）；seed 只复制到 operator 自己的卷，不构成再授权，
  对外分发仓库/镜像前需确认许可（见 DATA_DIR.md §7）。
- **真实外部服务未实测**：Discord 真网关投递（im/messages、bots）、
  TTS/STT/embedding/decision/rerank 真 provider、ModelScope 真账号
  sync、ghproxy/pypi 真镜像站、插件 github/url 真远程安装，均只有
  单元/contract 测试与注入 seam，未在本基线用真实凭据/网络验收。
- **TOTP 是否实现待决策**（现 cut feature，见棘轮 C 类）。
- **push 待用户指令**：本分支不 push、不动 master；合并与推送目标
  由用户/协调者决定。
