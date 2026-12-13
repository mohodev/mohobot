# 旧 /api 退场盘点与路线

> **删除批已执行（2026-12-13，基线 `9b4a236`）**：117 个旧操作中
> **101 个已移除、16 个保留 deprecated**。移除条件逐条核实：dashboard
> 零引用（残余 `runtimeStatus` 已迁 `mohoV1.runtimeStatus`、generated
> 旧 client `dashboard/src/api/generated/moho` 116 操作整删、
> `generate:api` 脚本删除）+ 有 real v1 等价（moho 域镜像 71 条 +
> AstrBot 域等价 30 条）。保留的 16 条 = confirmation 发行、auth
> me/logout、bootstrap 5 条、README/DEPLOY 公开的 status/health、
> docs/MCP.md 公开的 mcp 4 条、以及无 v1 等价的 ops/chat-log
> （SessionsPage 在用）与 memory/semantic/index。保留面响应统一带
> `Deprecation: true` 头，`docs/openapi.yaml` 中标 `deprecated: true`；
> 被移除操作无 route policy，请求 fail-closed 403。逐条处置见文末
> 「删除批逐条处置表」。下文为删除前的盘点记录（历史）。

核对日期：2026-12-13（docs-final2 终刷，最终基线 `b7b5108`；
docs-refresh2 基线 `f811940`、第一批基线 `c717f9b`、第二批基线
`279cc69` 为历史）。本文是
`docs/ASTRBOT_PARITY.md`「旧 /api（非 v1）退场标准」的执行盘点：
逐条列出旧路由的前端使用情况与处置。数字为 grep 实测，口径见下；
与代码不一致时以代码为准并顺手修本文。

## 口径与总览

- **后端旧面 117 操作 / 106 路径**（最终基线 `b7b5108` 实测，与
  `docs/openapi.yaml` 旧段一致）= `src/admin/route-policy.ts` 手写
  `BASE_ROUTE_POLICIES` 108 条 policy（其中 3 条展开多操作：
  world/day-plan、world tick/events、tasks pause/resume/run，
  展开后 112 操作）+ 不进 policy 的 bootstrap 5 条
  （`POST /api/auth/login`、`/api/auth/session`、
  `/api/auth/bootstrap/session`、`GET /api/setup/status`、
  `POST /api/setup/init`，在 `server.ts` 直派）。
  （旧版本文写「112 条 = 107 + 5」口径有误，112 是 policy 展开
  操作数；下文「112 条」均指该展开口径，旧路由一条未删。）
- **前端旧调用面**（`dashboard/src`，排除 `api/generated/`）：
  - generated moho client（`api/generated/moho`，116 个操作）被
    `mohoApi.*` 引用的调用点：第一批前 **58** 处 / 53 个函数，
    第一批后 **42** 处 / 38 个函数，第二批后 **25** 处 / 25 个
    函数（其中 2 处是注释示例与 confirmation 发行，见保留例外；
    其余 23 处均为 C 类待补域）。
  - 手写旧路径字面量（`"/api/..."` 非 v1）：第一批前 **24** 处，
    第一批后 **17** 处，第二批后 **11** 处（UsersPage 4 +
    TasksPage reconcile 1 为 C 类；余 6 处为 confirmation/bootstrap
    保留例外与注释/前缀判断）。
- **第一批迁移**：16 个 `mohoApi.*` 调用点 + 7 处手写字面量
  （含 4 处无后端的 `/api/stat/*` 死 fallback）；5 个 Moho 专属页
  （World / Device / Affinity / Memory / Jargon）零旧 `/api` 调用。
- **第二批迁移（B 类）**：17 个 `mohoApi.*` 调用点 + 6 处手写
  字面量。ConsolePage logs → `GET /api/v1/logs/history` +
  `logs/live` SSE（断开降级 history 轮询，after 均为 seq）；
  BotsPage bots/restart/reload → v1 bots/plugins；runtimeStatus
  4 处 → `GET /api/v1/bots`；PluginViewCard bridge-sdk →
  `GET /api/v1/plugins/page-bridge-sdk.js`；TasksPage
  tasks/pause/resume/run/future 列表/调度 → v1 cron/jobs；
  SessionsPage 会话列表/删除 → v1 conversations。形状适配在
  `dashboard/src/api/moho-v1.ts` + 纯函数
  `mohoV1Adapters.mjs`（单测 `mohoV1Adapters.test.mjs`）。
  confirmation 写全部保留 `confirmed()` 人工输入「确认」：
  nonce 绑定实际 v1 method/path/body，http.ts 自动补 nonce
  见到已有 header 跳过，不绕过人工确认（已核实）。
  后端最小补字段（无新路由、注册表/棘轮不变）：cron/jobs
  `type=future` 列表含被 job 引用的 occurrence 且
  future 项带 `max_retries`，create 接受 `max_retries`
  并透传 FutureTask（occurrence/手动 run 均透传）；
  conversations 项带 `source`/`message_count`。
  语义变化（已核对权限档位不变）：plugin reload 由 per-bot
  变为所有加载该插件的 bot 一并重载（plugins.write 与
  plugin.reload 同为 admin 档）；bots 列表含已配置未加载的
  bot；runtimeStatus 改 gateway.read（与 status.read 同为
  read 档）；future 列表改 cron.read 全量（旧版非 admin
  按 owner 过滤，同为 read 档）；conversations 列表比旧
  ops sessions 更宽（含 webchat/chat_log 来源，chat_log
  append-only 不可删、页面已隐藏其删除按钮；删除
  conversations.write 与 sessions.chat.delete 同为
  operator 档）。顺带修复：ConsolePage 旧读法把 after 当
  ts 且把分页对象当数组，日志实际读不到；SessionsPage
  各 tab 改独立加载，单个来源失败不再拖垮整页。
- **第三批（C 类补域，2026-12-12）**：moho 域再增 29 条 real 路由
  （models/metrics/users/sessions/tokens/audit 类/discord-chat-log/
  guild/gateway+per-bot plugins/tasks pause+resume+reconcile，见下表），
  前端迁移 24 个 `mohoApi.*` 调用点（42 → 18，剩余全为 B 类 + D 类
  confirmation 发行）+ 5 处手写旧字面量（Users 4 + Tasks reconcile 1）；
  Models / Users 两页零旧 `/api` 调用。旧后端路由仍**一条未删**。
- **第四批（剩余 C 类补面，2026-12-12）**：moho 域再增 29 条 real
  路由（world schedule 写/dry-run/trace、memory expressions 7 条 +
  semantic 治理 5 条、behavior dry-run、characters import/cross-chat、
  mcp policy/audit/call、config 发布流水线 6 条、extensions、
  debug/chat/capabilities，见下表），至此 C 类清单清零。均无前端
  页面，本批前端迁移 0 处；实测前端残余 `mohoApi.*` 真调用仅
  SessionsPage `opsChatLogRead` 1 处（B 类）+ confirmation 发行
  （D 类保留例外）。debug/chat/capabilities 仅只读能力清单，
  不执行聊天、不绕正式 pipeline，权限门 `debug.chat` 原样。
  旧后端路由仍**一条未删**。
- 旧后端路由**一条未删**：删除门槛（无前端调用 + 有 v1 等价 +
  确认无外部调用方 + policy/OpenAPI/契约同步）尚未满足，见文末。
- **当前最终基线收口状态（`b7b5108`，2026-12-13 实测）**：v1 注册表
  421 条（real 415 / degraded 6 / unsupported 0）、SDK 334 差集零、
  extra 87 = moho 域 74 + 别名 13、棘轮 6（历史 322→6）、
  degraded-all 0；acceptance 爬虫 PASS（failedRoutes=0）；
  moho 域 74 条 = 第一批 16 + 第三批 29 + 第四批 29，C 类清零，
  old-api 迁移的 v1 侧完成。legacy 形状兜底
  `src/admin/astrbot-v1.ts` 已删除、legacy 域清空。前端残余
  `mohoApi.*` 真调用
  仅 SessionsPage `opsChatLogRead` 1 处 + confirmation 发行
  （grep 实测）；删除批仍待外部调用方确认与用户指令（push 亦然）。

处置代码：

| 代码 | 含义 |
|---|---|
| A 已迁 | 前端已切 v1，旧路由只剩外部调用方确认后可删 |
| B 可迁 | 已有 real v1 等价，前端未迁（形状适配即可） |
| C 需补 | 无 v1 等价，需补 `/api/v1/moho/*` 专属域或扩现有域 |
| D 保留 | 保留例外（confirmation 发行 / bootstrap） |
| E 候选 | 前端无使用；确认无外部调用后可直接进删除候选 |

## 本包新增 v1 路由（registry-only extra）

`src/admin/v1/domains/moho.ts` 新增 16 条 `/api/v1/moho/*` real 路由，
permission / risk / confirmation 与旧 policy 逐条对齐（测试
`moho.test.ts` 有对照表）。它们不在 AstrBot SDK 内，属 registry-only
extra（历史预计：注册表 344 → 360 条、extra 10 → 26 条；最终基线
实测注册表 421 条、extra 87 条、棘轮 6，moho 域共 74 条全 real）。
前端适配层 `dashboard/src/api/moho-v1.ts` 把 v1 envelope 摊平回
旧 `{ ok, ...payload }` 形状，页面逻辑不变；confirmation 写仍走
`confirmed()` 人工输入「确认」，目标路径换 v1。

| v1 路由 | 旧路由 | permission / risk / conf |
|---|---|---|
| GET /api/v1/moho/world | GET /api/world | world.read / read / - |
| GET /api/v1/moho/world/day-plan | GET /api/world/day-plan | world.read / read / - |
| GET /api/v1/moho/world/schedule | GET /api/world/schedule | world.read / read / - |
| POST /api/v1/moho/world/tick | POST /api/world/tick | world.write / reversible / - |
| POST /api/v1/moho/world/events | POST /api/world/events | world.write / reversible / - |
| POST /api/v1/moho/world/schedule/{schedule_id}/trust | POST /api/world/schedule/{id}/trust | world.confirm / impact / ✓ |
| GET /api/v1/moho/device | GET /api/device | device.read / read / - |
| POST /api/v1/moho/device/transition | POST /api/device/transition | device.write / reversible / - |
| GET /api/v1/moho/affinity | GET /api/affinity | memory.read / read / - |
| POST /api/v1/moho/affinity/adjust | POST /api/affinity/adjust | memory.write / impact / ✓ |
| GET /api/v1/moho/memory | GET /api/memory | memory.metadata.read / read / - |
| GET /api/v1/moho/memory/jargon | GET /api/memory/jargon | memory.read / read / - |
| POST /api/v1/moho/memory/jargon/approve | POST /api/memory/jargon/approve | memory.write / impact / ✓ |
| POST /api/v1/moho/memory/jargon/reject | POST /api/memory/jargon/reject | memory.write / impact / ✓ |
| GET /api/v1/moho/memory/{memory_key} | GET /api/memory/{key} | memory.read / read / - |
| DELETE /api/v1/moho/memory/{memory_key} | DELETE /api/memory/{key} | memory.delete / dangerous / ✓ |

### 第三批新增 v1 路由（C 类补域，29 条 real）

同域续补，permission / risk / confirmation 与旧 policy 逐条对齐
（`moho.test.ts` 对照表 45 条）。（历史预计注册表 362 → 391 条；
最终基线实测 421 条、extra 87 条、棘轮 6，barrel/degraded/openapi
三个 `--check` 全绿。）
catalog / modelDashboard 由 `AdminServer.#v1Deps` 注入与旧路由
同一实例；其余 facade（auth/ops/botControl/guildPlanner/
taskControl/futureTasks/discordChatLog）本就在 deps/opts 内。

| v1 路由 | 旧路由 | permission / risk / conf |
|---|---|---|
| GET /api/v1/moho/models | GET /api/models | models.read / read / - |
| GET /api/v1/moho/models/health | GET /api/models/health | models.read / read / - |
| GET /api/v1/moho/models/dashboard | GET /api/models/dashboard | models.read / read / - |
| GET /api/v1/moho/models/usage/{bot_id} | GET /api/models/usage/{botId} | models.read / read / - |
| GET /api/v1/moho/models/health/{provider_id} | GET /api/models/health/{providerId} | models.read / read / - |
| GET /api/v1/moho/metrics | GET /api/metrics | metrics.read / read / - |
| GET /api/v1/moho/users | GET /api/admin/users | users.read / read / - |
| POST /api/v1/moho/users | POST /api/admin/users | users.create / impact / ✓ |
| PATCH /api/v1/moho/users/{user_id} | PATCH /api/admin/users/{id} | users.update / impact / ✓ |
| POST /api/v1/moho/users/{user_id}/password | POST /api/admin/users/{id}/password | users.credentials.rotate / dangerous / ✓ |
| GET /api/v1/moho/auth/sessions | GET /api/auth/sessions | sessions.read / read / - |
| DELETE /api/v1/moho/auth/sessions/{session_id} | DELETE /api/auth/sessions/{id} | sessions.revoke / reversible / - |
| GET /api/v1/moho/auth/temporary-tokens | GET /api/auth/temporary-tokens | tokens.read / read / - |
| POST /api/v1/moho/auth/temporary-tokens | POST /api/auth/temporary-tokens | tokens.create / dangerous / ✓ |
| DELETE /api/v1/moho/auth/temporary-tokens/{token_id} | DELETE /api/auth/temporary-tokens/{id} | tokens.revoke / impact / ✓ |
| GET /api/v1/moho/admin/actions | GET /api/admin/actions | admin.actions.read / read / - |
| GET /api/v1/moho/admin/audit | GET /api/admin/audit | audit.read / read / - |
| GET /api/v1/moho/ops/operator-audit | GET /api/ops/operator-audit | audit.read / read / - |
| GET /api/v1/moho/ops/operator-tools | GET /api/ops/operator-tools | audit.read / read / - |
| GET /api/v1/moho/social/disclosure-audit | GET /api/social/disclosure-audit | audit.read / read / - |
| GET /api/v1/moho/ops/discord-chat-log | GET /api/ops/discord-chat-log | chats.log.read / read / - |
| GET /api/v1/moho/bots/{bot_id}/gateway | GET /api/bots/{id}/gateway | gateway.read / read / - |
| GET /api/v1/moho/bots/{bot_id}/plugins | GET /api/bots/{id}/plugins | plugin.read / read / - |
| GET /api/v1/moho/guild/inventory | GET /api/guild/inventory | guild.read / read / - |
| POST /api/v1/moho/guild/plan | POST /api/guild/plan | guild.read / read / - |
| POST /api/v1/moho/guild/apply | POST /api/guild/apply | guild.manage / impact / ✓ |
| POST /api/v1/moho/tasks/{task_id}/pause | POST /api/tasks/{id}/pause | tasks.control / impact / ✓ |
| POST /api/v1/moho/tasks/{task_id}/resume | POST /api/tasks/{id}/resume | tasks.control / impact / ✓ |
| POST /api/v1/moho/tasks/future/{task_id}/reconcile | POST /api/tasks/future/{id}/reconcile | tasks.control / impact / ✓ |

### 第四批新增 v1 路由（剩余 C 类补面，29 条 real）

同域续补，permission / risk / confirmation 与旧 policy 逐条对齐
（`moho.test.ts` 对照表 74 条）。实测结果（历史，基线 `f811940`）：
注册表 392 → 421 条、extra 87 条（moho 74 + 别名 13）、当时棘轮 31
（本批全 real，棘轮缩小来自同期其它包翻 real）；其后棘轮继续
31 → 8 → 6，最终基线 `b7b5108` 三个 gen `--check` 全绿。
expressionGov / semanticGov 由
`AdminServer.#v1Deps` 注入与旧路由同一实例；其余 facade
（characters / mcp / configPublication / extensions / debugChat /
crossChat）本就在 deps/opts 内。均无前端页面，只补后端面。

| v1 路由 | 旧路由 | permission / risk / conf |
|---|---|---|
| POST /api/v1/moho/world/schedule | POST /api/world/schedule | world.write / reversible / - |
| POST /api/v1/moho/world/schedule/dry-run | POST /api/world/schedule/dry-run | world.read / read / - |
| GET /api/v1/moho/world/trace | GET /api/world/trace | world.read / read / - |
| GET /api/v1/moho/memory/expressions | GET /api/memory/expressions | memory.read / read / - |
| POST /api/v1/moho/memory/expressions/approve | POST /api/memory/expressions/approve | memory.write / impact / ✓ |
| POST /api/v1/moho/memory/expressions/reject | POST /api/memory/expressions/reject | memory.write / impact / ✓ |
| POST /api/v1/moho/memory/expressions/bulk-delete | POST /api/memory/expressions/bulk-delete | memory.delete / dangerous / ✓ |
| GET /api/v1/moho/memory/expressions/recycle-bin | GET /api/memory/expressions/recycle-bin | memory.read / read / - |
| POST /api/v1/moho/memory/expressions/restore | POST /api/memory/expressions/restore | memory.write / impact / ✓ |
| GET /api/v1/moho/memory/expressions/export | GET /api/memory/expressions/export | memory.read / read / - |
| POST /api/v1/moho/memory/semantic/bulk-delete | POST /api/memory/semantic/bulk-delete | memory.delete / dangerous / ✓ |
| GET /api/v1/moho/memory/semantic/recycle-bin | GET /api/memory/semantic/recycle-bin | memory.read / read / - |
| POST /api/v1/moho/memory/semantic/restore | POST /api/memory/semantic/restore | memory.write / impact / ✓ |
| GET /api/v1/moho/memory/semantic/export | GET /api/memory/semantic/export | memory.read / read / - |
| POST /api/v1/moho/memory/semantic/import-dry-run | POST /api/memory/semantic/import-dry-run | memory.read / read / - |
| POST /api/v1/moho/behavior/dry-run | POST /api/behavior/dry-run | behavior.dry-run / read / - |
| POST /api/v1/moho/characters/import | POST /api/characters/import | characters.import / impact / ✓ |
| POST /api/v1/moho/characters/cross-chat | POST /api/characters/cross-chat | characters.crosschat / reversible / - |
| GET /api/v1/moho/mcp/policy | GET /api/mcp/policy | mcp.read / read / - |
| GET /api/v1/moho/mcp/audit | GET /api/mcp/audit | mcp.read / read / - |
| POST /api/v1/moho/mcp/call | POST /api/mcp/call | mcp.call / impact / ✓ |
| GET /api/v1/moho/config/publication | GET /api/config/publication | config.publish / read / - |
| POST /api/v1/moho/config/publish | POST /api/config/publish | config.publish / dangerous / ✓ |
| POST /api/v1/moho/config/ack | POST /api/config/ack | config.publish / impact / ✓ |
| POST /api/v1/moho/config/rollback | POST /api/config/rollback | config.publish / dangerous / ✓ |
| GET /api/v1/moho/config/activation-receipts | GET /api/config/activation-receipts | config.publish / read / - |
| POST /api/v1/moho/config/activation-receipt | POST /api/config/activation-receipt | config.publish / impact / ✓ |
| GET /api/v1/moho/extensions | GET /api/extensions | extensions.read / read / - |
| GET /api/v1/moho/debug/chat/capabilities | GET /api/debug/chat/capabilities | debug.chat / read / - |

第三批顺带修复的潜伏问题：UsersPage 撤销会话原走 `confirmed()`
发 nonce，但旧 policy 该路由 confirmation:false，发行口必回 403
「target is not confirmable」，撤销实际必失败。v1 保持 parity
（reversible / 无 confirmation），前端保留人工 prompt、不再发 nonce。

顺带修复的潜伏问题（只在 v1 侧，旧路由冻结不动）：

- AffinityPage 一直发送 `reason` 字段，旧 `parseAffinityAdjust`
  以 unknown field 拒绝（调整实际必失败）；v1 接受合法 reason 枚举。
- AffinityPage 的 botId 可空，旧校验必填；v1 单 bot 时自动解析
  （与 world/device 的 stateBotId 语义一致）。
- 旧校验抛普通 Error 最终映射 500；v1 映射 400。

另外删除了 `dashboard/src/api/v1.ts` 里 4 处 `/api/stat/*`
（version / start-time / restart-core / versions）legacy fallback：
后端根本没有这些路由，fallback 永不可能成功；v1 stats 路由均为
real。`withLegacyFallback` / `firstSuccessfulResponse` /
`isLegacyFallbackError` 一并移除（无其他使用方）。

## 前端旧调用点清单（按页/文件，迁移后剩余）

Moho 专属页（`dashboard/src/views/moho/`）：

| 页面 | 旧调用 | 处置 |
|---|---|---|
| WorldPage | ~~6~~ → 0 | A 本包已迁 |
| DevicePage | ~~2~~ → 0 | A 本包已迁 |
| AffinityPage | ~~2+1 字面量~~ → 0 | A 本包已迁 |
| MemoryPage | ~~3+1 字面量~~ → 0 | A 本包已迁 |
| JargonPage | ~~3+1 字面量~~ → 0 | A 本包已迁 |
| BotsPage | botsList / pluginReload / runtimeRestart + 2 字面量（gatewayRead / pluginsList / guildInventory / guildPlan 已迁 v1 moho 域） | B 剩余 |
| ModelsPage | ~~5~~ → 0 | A 第三批已迁 |
| SessionsPage | opsSessionsRead / opsChatLogRead / opsSessionsDelete + 1 字面量（discord-chat-log / audit / disclosure / operator-audit 已迁 v1 moho 域） | B 剩余 |
| TasksPage | tasksRead / tasksControlRun / futureTasks{List,Schedule} + 2 字面量（pause/resume/reconcile 已迁 v1 moho 域） | B 剩余 |
| UsersPage | ~~7+4 字面量~~ → 0 | A 第三批已迁 |

非专属页：

| 文件 | 旧调用 | 处置 |
|---|---|---|
| views/ConsolePage.vue | ~~logsRead ×2~~ → 0 | A 第二批已迁 history+live（seq 游标） |
| views/WelcomePage.vue | ~~metricsRead / runtimeStatus~~ → 0 | A metrics 第三批迁 moho 域、runtimeStatus 第二批迁 v1 bots |
| components/overview/OverviewStatus.vue | ~~runtimeStatus~~ → 0 | A 第二批已迁 |
| components/shared/WaitingForRestart.vue | ~~runtimeStatus~~ → 0 | A 第二批已迁 |
| layouts/.../VerticalHeader.vue | ~~runtimeStatus~~ → 0 | A 第二批已迁 |
| components/chat/.../PluginViewCard.vue | ~~GET /api/plugin/page/bridge-sdk.js~~ → v1 | A 第二批已迁（旧路径无后端必失败） |
| api/http.ts | POST /api/confirmations | D 保留例外 |
| api/moho.ts | confirmationIssue + confirmed() 注释示例 | D 保留例外 |
| utils/authFlow.mjs | /api/auth/{login,session,bootstrap/session} 字面量（401 豁免清单，非调用） | D 保留例外（bootstrap） |

## 后端旧路由逐条处置（112 条）

### A 已迁（第一批 16 条 + 第二批 11 条，前端零调用）

第一批：world 读/day-plan/schedule 读/tick/events/trust、device
读/transition、affinity 读/adjust、memory 列表/详情/删除、jargon
列表/approve/reject——即上表 16 条的旧孪生。

第二批：`GET /api/logs`、`GET /api/bots`、
`POST /api/bots/{id}/restart`、
`POST /api/bots/{id}/plugins/{pid}/reload`、`GET /api/status`、
`GET /api/tasks`、`POST /api/tasks/{id}/{pause,resume,run}`、
`GET /api/tasks/future`、`POST /api/tasks/future/schedule`、
`GET /api/ops/sessions`、`DELETE /api/ops/sessions/{key}`
（pause/resume 经核实后端 interval PATCH enabled 直达
taskControl.pause/resume，由 C 改判 B 并已迁；bridge-sdk 旧
路径无后端路由，不计入 112 条）。删前仍需确认无外部调用方
（脚本/插件/文档）。

### A 第三批新增（前端零调用）
第三批新增 A（前端零调用，29 条的旧孪生）：models 5 条、metrics、
admin/users 4 条、auth/sessions 2 条、auth/temporary-tokens 3 条
（前端只用 list，create/revoke 无页面但已补面）、admin/actions、
admin/audit、ops/operator-audit、ops/operator-tools、
social/disclosure-audit、ops/discord-chat-log、bots/{id}/gateway、
bots/{id}/plugins、guild inventory/plan/apply（apply 无页面）、
tasks/{id}/pause、tasks/{id}/resume、tasks/future/{id}/reconcile。

第四批新增 A（无前端页面、后端已补面，29 条的旧孪生）：world
schedule 写/dry-run/trace、memory expressions 7 条 + semantic
治理 5 条、behavior dry-run、characters import/cross-chat、
mcp policy/audit/call、config 发布流水线 6 条、extensions、
debug/chat/capabilities。至此 C 类清零。

### B 已有 v1 等价、前端未迁

| 旧路由 | 前端使用 | v1 等价（real） | 备注 |
|---|---|---|---|
| GET /api/logs | ~~ConsolePage~~ 第二批已迁 | GET /api/v1/logs/history + live | after 为 seq；页面旧 ts 读法一并修复 |
| GET /api/bots | ~~BotsPage~~ 第二批已迁 | GET /api/v1/bots | 字段同形；另含已配置未加载 bot |
| GET /api/bots/{id} | 无 | GET /api/v1/bots/{bot_id} | |
| POST /api/bots/{id}/restart | ~~BotsPage~~ 第二批已迁 | POST /api/v1/bots/{bot_id}/restart | permission/risk/conf 全对齐 |
| POST /api/bots/{id}/plugins/{pid}/reload | ~~BotsPage~~ 第二批已迁 | POST /api/v1/plugins/{plugin_id}/reload | plugin.reload→plugins.write（同 admin 档）；语义扩为全 bot 重载 |
| GET /api/providers | 无 | GET /api/v1/providers | 形状不同（AstrBot provider 配置） |
| POST /api/providers/{id}/probe | 无 | POST /api/v1/providers/{provider_id}/test | permission providers.probe 对齐 |
| GET /api/characters[/{id}]、POST、PUT | 无 | personas CRUD | permission characters.write、conf 对齐 |
| knowledge-bases 全套 12 条 | 无 | /api/v1/knowledge-bases/* | documents upsert→upload 形状不同；其余基本对齐 |
| GET /api/auth/me | 无 | GET /api/v1/auth/me | |
| POST /api/auth/logout | 无 | POST /api/v1/auth/logout | |
| GET /api/status | ~~4 处~~ 第二批已迁 | GET /api/v1/bots | bots 字段全覆盖；now 改客户端时刻；gateway.read 与 status.read 同档 |
| GET /api/admin/health | 无 | GET /api/v1/stats | healthSnapshot 字段需核对 |
| GET /api/tasks、POST /api/tasks/{id}/{pause,resume,run} | ~~TasksPage~~ 第二批已迁 | GET /api/v1/cron/jobs?type=interval、POST .../run、PATCH enabled | tasks.*→cron.* 同档；interval PATCH 直达 pause/resume |
| GET /api/tasks/future、POST schedule | ~~TasksPage~~ 第二批已迁 | cron/jobs?type=future、POST cron/jobs run_once | 白名单同为 world.tick/discord.deliver；max_retries 已补透传；列表 owner 过滤放宽（见总览） |
| GET /api/ops/sessions、DELETE /api/ops/sessions/{key} | ~~SessionsPage~~ 第二批已迁 | GET /api/v1/conversations、DELETE /api/v1/conversations/{id} | sessions.chat.*→conversations.* 同档；删除需 body.user_id；来源更宽、chat_log 不可删 |
| GET /api/ops/chat-log | SessionsPage | GET /api/v1/logs/history?source=chat 或 conversations 详情 | 权限面不同（chats.log.read），接线层决定 |
| GET /api/mcp/tools | 无 | GET /api/v1/tools | |
| POST /api/debug/chat | 无 | POST /api/v1/chat | capabilities 无等价，见 C |

### C 需补 v1（已清零：第三/四批补入 /api/v1/moho/*，下表未划线行是补面前盘点、划线行是已补记录）

| 旧路由组 | 前端使用 | 说明 |
|---|---|---|
| GET /api/models、/models/health、/models/dashboard、/models/usage/{botId}、/models/health/{providerId} | ModelsPage 全页 | 模型目录/健康/用量是 Moho 专属，stats/provider-tokens 只覆盖 token 量 |
| GET /api/metrics | WelcomePage | runtimeMetrics 快照无 v1 等价 |
| GET /api/bots/{id}/gateway、GET /api/bots/{id}/plugins | BotsPage | per-bot gateway/plugins 视图，v1 bots/plugins 是全局形状 |
| GET /api/guild/inventory、POST /api/guild/plan、POST /api/guild/apply | BotsPage（前两） | Discord guild 规划，AstrBot 无概念 |
| admin/users CRUD + password、auth/sessions 列表/吊销、auth/temporary-tokens 全套 | UsersPage | v1 account 是自助改密、api-keys 是另一套凭据，都不是用户管理等价物；permission/conf 必须原样搬 |
| ~~GET /api/admin/audit、/ops/operator-audit、/ops/operator-tools、/social/disclosure-audit、GET /api/admin/actions~~ | SessionsPage（前三类） | A 第三批已补面（/api/v1/moho/admin/*、ops/*、social/*；trace 域已 real 但语义不同，不作审计等价） |
| GET /api/ops/discord-chat-log | SessionsPage | Discord 原始日志缓冲无 v1 等价 |
| POST /api/tasks/future/{id}/reconcile | TasksPage | reconcile 是 Moho 专属（pause/resume 已核实等价并第二批迁走） |
| ~~GET /api/models 等 5 条~~ | ~~ModelsPage 全页~~ | A 第三批已补面并迁页（/api/v1/moho/models*） |
| ~~GET /api/metrics~~ | ~~WelcomePage~~ | A 第三批已补面并迁调用（/api/v1/moho/metrics） |
| ~~GET /api/bots/{id}/gateway、/plugins~~ | ~~BotsPage~~ | A 第三批已补面并迁调用（/api/v1/moho/bots/{bot_id}/*） |
| ~~GET /api/guild/inventory、POST /api/guild/plan、/apply~~ | ~~BotsPage（前两）~~ | A 第三批已补面（apply 无页面）；前两已迁调用 |
| ~~admin/users CRUD + password、auth/sessions、auth/temporary-tokens 全套~~ | ~~UsersPage~~ | A 第三批已补面并迁页；permission/conf 原样搬（含 role.assign/disable/tokens 角色上限细粒度校验） |
| ~~GET /api/admin/audit、/ops/operator-audit、/ops/operator-tools、/social/disclosure-audit、/api/admin/actions~~ | ~~SessionsPage（前三类）~~ | A 第三批已补面；SessionsPage 审计类已迁，operator-tools/actions 无页面 |
| ~~GET /api/ops/discord-chat-log~~ | ~~SessionsPage~~ | A 第三批已补面并迁调用 |
| ~~POST /api/tasks/{id}/pause、/resume；/tasks/future/{id}/reconcile~~ | ~~TasksPage~~ | A 第三批已补面并迁调用 |
| ~~POST /api/world/schedule、/world/schedule/dry-run、GET /api/world/trace~~ | 无 | A 第四批已补面（/api/v1/moho/world/*） |
| ~~memory/expressions 全套 7 条、memory/semantic 治理 5 条~~ | 无 | A 第四批已补面（/api/v1/moho/memory/expressions*、semantic/*） |
| ~~POST /api/behavior/dry-run~~ | 无 | A 第四批已补面 |
| ~~POST /api/characters/import、/characters/cross-chat~~ | 无 | A 第四批已补面 |
| ~~GET /api/mcp/policy、/mcp/audit、POST /api/mcp/call~~ | 无 | A 第四批已补面 |
| ~~config/publication、publish、ack、rollback、activation-receipt(s) 6 条~~ | 无 | A 第四批已补面（/api/v1/moho/config/*） |
| ~~GET /api/extensions~~ | 无 | A 第四批已补面 |
| ~~GET /api/debug/chat/capabilities~~ | 无 | A 第四批已补面（只读能力清单，debug 语义标注见上） |

### D 保留例外

| 路由 | 理由 |
|---|---|
| POST /api/confirmations | confirmation nonce 发行口：http.ts 自动补 nonce 与 confirmed() 人工流程都依赖；apikey 通道刚接通。删除需先有 v1 发行口并同步拦截器，按 ASTRBOT_PARITY 标准保留 |
| POST /api/auth/login、GET /api/setup/status、POST /api/setup/init | 前端已切 v1（/api/v1/auth/*），但属 bootstrap 例外：删前需确认无外部脚本/旧客户端依赖 |
| POST /api/auth/session、/api/auth/bootstrap/session | master token 换 session 的 bootstrap 通道，无 v1 等价；authFlow 401 豁免清单引用 |

### E 前端无使用、删除候选（与 B/C 重叠者以 B/C 为准）

generated client 里 63 个操作前端从未引用（characters、knowledge、
mcp、config 发布、expressions/semantic 治理、setup/auth 旧入口等，
见上表「前端使用：无」行）。这些路由的去留不取决于前端，而取决于
外部调用方（运维脚本、插件、文档、React 旧版备份）——删除前必须
逐域确认，这也是本包不删任何旧路由的原因。

## 删除门槛与剩余路线

单条旧路由可删，当且仅当同时满足：

1. 前端全仓 grep 无引用（generated client 重新生成后亦无）；
2. 有 v1 等价且已上线验证（或业务确认废弃）；
3. 确认无外部调用方（脚本/插件/文档/旧客户端），一次删一个域；
4. route-policy、docs/openapi.yaml、契约测试、generated moho
   client 同步移除/重生成。

建议批次：

1. **第一批（A 类专属页）已完成**：moho 域 16 条 + 5 个专属页
   迁移（见上表）。
2. **第二批（B 类前端迁移）已完成**：ConsolePage logs、BotsPage
   bots/restart/reload、runtimeStatus 4 处、PluginViewCard
   bridge-sdk、TasksPage cron 部分、SessionsPage 会话 tab。
   B 类仅剩无前端使用的条目（providers/characters/knowledge/
   auth me/logout/admin health/mcp tools/debug chat 等）与
   ops/chat-log（SessionsPage 唯一残余 `mohoApi` 真调用；页面
   未传 channelId 必 400，权限面 chats.log.read 与 logs
   source=chat 的接线决定未定）。
3. **第三批（C 类补域）已完成**：moho 域续补 29 条（见上表），
   Models/Users 两页零旧调用，Sessions/Bots/Tasks/Welcome 的
   C 类调用已迁。
4. **第四批（剩余 C 类补面）已完成**：moho 域再补 29 条无页面
   后端面（见上表），C 类清零。协调者收尾已完成：barrel/degraded/
   openapi 已重生成，最终基线注册表实测 421 条
   （real 415 / degraded 6 / unsupported 0）、extra 87 条、棘轮 6，
   v1-contract pin 为 SDK 334 / 注册表 421 / 棘轮 6。
   legacy `astrbot-v1.ts` 已删除、legacy 域清空。
5. **删除批**：A 类先行（外部确认后），随后按域推进；
   confirmation/bootstrap 最后，待 v1 发行口与拦截器同步切换。

## 删除批逐条处置表（117 操作，2026-12-13）

口径：policy 展开 112 操作 + pre-auth bootstrap 5 操作。消费者盘点：
dashboard（手写字面量 + generated client 调用点）、后端测试、docs、
plugins/extensions/scripts（插件/扩展无旧 /api 引用，scripts 仅
acceptance 用 confirmations/bootstrap、update 健康检查示例用
/api/status）。「文档公开」指 README/DEPLOY/MCP 等用户面文档点名
的端点，保留 deprecated；openapi.yaml 旧段随删除同步移除 90 路径
（433 → 343 路径，437 操作）。

| 方法 | 旧路径 | 处置 | v1 等价 | 理由 |
|---|---|---|---|---|
| GET | `/api/auth/me` | 保留 deprecated | GET /api/v1/auth/me | auth 入口，外部脚本可能依赖 |
| POST | `/api/auth/logout` | 保留 deprecated | POST /api/v1/auth/logout | auth 入口 |
| GET | `/api/auth/sessions` | 已移除 | GET /api/v1/moho/auth/sessions | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/auth/temporary-tokens` | 已移除 | GET /api/v1/moho/auth/temporary-tokens | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/auth/temporary-tokens` | 已移除 | POST /api/v1/moho/auth/temporary-tokens | 前端零引用（generated client 已删）+ v1 等价 real |
| DELETE | `/api/auth/temporary-tokens/{id}` | 已移除 | DELETE /api/v1/moho/auth/temporary-tokens/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| DELETE | `/api/auth/sessions/{id}` | 已移除 | DELETE /api/v1/moho/auth/sessions/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/metrics` | 已移除 | GET /api/v1/moho/metrics | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/logs` | 已移除 | GET /api/v1/logs/history | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/models` | 已移除 | GET /api/v1/moho/models | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/models/health` | 已移除 | GET /api/v1/moho/models/health | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/models/dashboard` | 已移除 | GET /api/v1/moho/models/dashboard | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/models/usage/{id}` | 已移除 | GET /api/v1/moho/models/usage/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/models/health/{id}` | 已移除 | GET /api/v1/moho/models/health/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/world/schedule` | 已移除 | GET /api/v1/moho/world/schedule | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/world/trace` | 已移除 | GET /api/v1/moho/world/trace | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/tasks/future` | 已移除 | GET /api/v1/cron/jobs?type=future | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/tasks/future/schedule` | 已移除 | POST /api/v1/cron/jobs（run_once） | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/tasks/future/{id}/reconcile` | 已移除 | POST /api/v1/moho/tasks/future/{id}/reconcile | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/providers` | 已移除 | GET /api/v1/providers | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/extensions` | 已移除 | GET /api/v1/moho/extensions | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/providers/{id}/probe` | 已移除 | POST /api/v1/providers/{id}/test | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/status` | 保留 deprecated | GET /api/v1/bots | README 健康检查公开文档 |
| GET | `/api/debug/chat/capabilities` | 已移除 | GET /api/v1/moho/debug/chat/capabilities | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/debug/chat` | 已移除 | POST /api/v1/chat | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/bots` | 已移除 | GET /api/v1/bots | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/bots/{id}` | 已移除 | GET /api/v1/bots/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/bots/{id}/gateway` | 已移除 | GET /api/v1/moho/bots/{id}/gateway | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/bots/{id}/plugins` | 已移除 | GET /api/v1/moho/bots/{id}/plugins | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/bots/{id}/restart` | 已移除 | POST /api/v1/bots/{id}/restart | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/bots/{id}/plugins/{id}/reload` | 已移除 | POST /api/v1/plugins/{id}/reload | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/admin/actions` | 已移除 | GET /api/v1/moho/admin/actions | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/admin/audit` | 已移除 | GET /api/v1/moho/admin/audit | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/ops/sessions` | 已移除 | GET /api/v1/conversations | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/ops/chat-log` | 保留 deprecated | —（logs/history?source=chat 需 channel_id 且权限面不同） | dashboard SessionsPage 在用，无等价 v1 |
| GET | `/api/ops/discord-chat-log` | 已移除 | GET /api/v1/moho/ops/discord-chat-log | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/ops/operator-audit` | 已移除 | GET /api/v1/moho/ops/operator-audit | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/ops/operator-tools` | 已移除 | GET /api/v1/moho/ops/operator-tools | 前端零引用（generated client 已删）+ v1 等价 real |
| DELETE | `/api/ops/sessions/{id}` | 已移除 | DELETE /api/v1/conversations/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/tasks` | 已移除 | GET /api/v1/cron/jobs?type=interval | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/tasks/{id}/pause` | 已移除 | POST /api/v1/moho/tasks/{id}/pause | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/tasks/{id}/resume` | 已移除 | POST /api/v1/moho/tasks/{id}/resume | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/tasks/{id}/run` | 已移除 | POST /api/v1/cron/jobs/interval:{id}/run | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/admin/health` | 保留 deprecated | GET /api/v1/stats | DEPLOY.md 公开文档 |
| GET | `/api/admin/users` | 已移除 | GET /api/v1/moho/users | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/admin/users` | 已移除 | POST /api/v1/moho/users | 前端零引用（generated client 已删）+ v1 等价 real |
| PATCH | `/api/admin/users/{id}` | 已移除 | PATCH /api/v1/moho/users/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/admin/users/{id}/password` | 已移除 | POST /api/v1/moho/users/{id}/password | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/confirmations` | 保留 deprecated | —（无 v1 发行口） | dashboard/acceptance/API-key 通道在用 |
| GET | `/api/characters` | 已移除 | GET /api/v1/personas | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/characters` | 已移除 | POST /api/v1/personas | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/characters/{id}` | 已移除 | GET /api/v1/personas/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| PUT | `/api/characters/{id}` | 已移除 | PUT /api/v1/personas/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/characters/import` | 已移除 | POST /api/v1/moho/characters/import | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/characters/cross-chat` | 已移除 | POST /api/v1/moho/characters/cross-chat | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/mcp/policy` | 保留 deprecated | GET /api/v1/moho/mcp/policy | docs/MCP.md 公开文档 |
| GET | `/api/mcp/tools` | 保留 deprecated | GET /api/v1/tools | docs/MCP.md 公开文档 |
| GET | `/api/mcp/audit` | 保留 deprecated | GET /api/v1/moho/mcp/audit | docs/MCP.md 公开文档 |
| POST | `/api/mcp/call` | 保留 deprecated | POST /api/v1/moho/mcp/call | docs/MCP.md 公开文档 |
| GET | `/api/memory` | 已移除 | GET /api/v1/moho/memory | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/memory/{id}` | 已移除 | GET /api/v1/moho/memory/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| DELETE | `/api/memory/{id}` | 已移除 | DELETE /api/v1/moho/memory/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/behavior/dry-run` | 已移除 | POST /api/v1/moho/behavior/dry-run | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/knowledge-bases` | 已移除 | GET /api/v1/knowledge-bases | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/knowledge-bases` | 已移除 | POST /api/v1/knowledge-bases | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/knowledge-bases/{id}` | 已移除 | GET /api/v1/knowledge-bases/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| DELETE | `/api/knowledge-bases/{id}` | 已移除 | DELETE /api/v1/knowledge-bases/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/knowledge-bases/{id}/documents` | 已移除 | GET /api/v1/knowledge-bases/{id}/documents | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/knowledge-bases/{id}/documents` | 已移除 | POST /api/v1/knowledge-bases/{id}/documents | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/knowledge-bases/{id}/documents/{id}` | 已移除 | GET /api/v1/knowledge-bases/{id}/documents/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| DELETE | `/api/knowledge-bases/{id}/documents/{id}` | 已移除 | DELETE /api/v1/knowledge-bases/{id}/documents/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/knowledge-bases/{id}/search` | 已移除 | GET /api/v1/knowledge-bases/{id}/search | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/knowledge-bases/{id}/bindings` | 已移除 | GET /api/v1/knowledge-bases/{id}/bindings | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/knowledge-bases/{id}/bindings` | 已移除 | POST /api/v1/knowledge-bases/{id}/bindings | 前端零引用（generated client 已删）+ v1 等价 real |
| DELETE | `/api/knowledge-bases/{id}/bindings/{id}/{id}` | 已移除 | DELETE /api/v1/knowledge-bases/{id}/bindings/{id}/{id} | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/memory/jargon` | 已移除 | GET /api/v1/moho/memory/jargon | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/memory/jargon/approve` | 已移除 | POST /api/v1/moho/memory/jargon/approve | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/memory/jargon/reject` | 已移除 | POST /api/v1/moho/memory/jargon/reject | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/memory/expressions` | 已移除 | GET /api/v1/moho/memory/expressions | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/memory/expressions/approve` | 已移除 | POST /api/v1/moho/memory/expressions/approve | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/memory/expressions/reject` | 已移除 | POST /api/v1/moho/memory/expressions/reject | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/memory/expressions/bulk-delete` | 已移除 | POST /api/v1/moho/memory/expressions/bulk-delete | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/memory/expressions/recycle-bin` | 已移除 | GET /api/v1/moho/memory/expressions/recycle-bin | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/memory/expressions/restore` | 已移除 | POST /api/v1/moho/memory/expressions/restore | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/memory/expressions/export` | 已移除 | GET /api/v1/moho/memory/expressions/export | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/memory/semantic/index` | 保留 deprecated | —（无 v1 等价） | 语义索引回填，无等价 v1 |
| POST | `/api/memory/semantic/bulk-delete` | 已移除 | POST /api/v1/moho/memory/semantic/bulk-delete | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/memory/semantic/recycle-bin` | 已移除 | GET /api/v1/moho/memory/semantic/recycle-bin | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/memory/semantic/restore` | 已移除 | POST /api/v1/moho/memory/semantic/restore | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/memory/semantic/export` | 已移除 | GET /api/v1/moho/memory/semantic/export | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/memory/semantic/import-dry-run` | 已移除 | POST /api/v1/moho/memory/semantic/import-dry-run | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/world` | 已移除 | GET /api/v1/moho/world | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/world/day-plan` | 已移除 | GET /api/v1/moho/world/day-plan | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/world/schedule` | 已移除 | POST /api/v1/moho/world/schedule | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/world/schedule/dry-run` | 已移除 | POST /api/v1/moho/world/schedule/dry-run | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/world/schedule/{id}/trust` | 已移除 | POST /api/v1/moho/world/schedule/{id}/trust | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/world/tick` | 已移除 | POST /api/v1/moho/world/tick | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/world/events` | 已移除 | POST /api/v1/moho/world/events | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/device` | 已移除 | GET /api/v1/moho/device | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/device/transition` | 已移除 | POST /api/v1/moho/device/transition | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/affinity` | 已移除 | GET /api/v1/moho/affinity | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/affinity/adjust` | 已移除 | POST /api/v1/moho/affinity/adjust | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/config/publication` | 已移除 | GET /api/v1/moho/config/publication | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/config/publish` | 已移除 | POST /api/v1/moho/config/publish | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/config/ack` | 已移除 | POST /api/v1/moho/config/ack | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/config/rollback` | 已移除 | POST /api/v1/moho/config/rollback | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/config/activation-receipts` | 已移除 | GET /api/v1/moho/config/activation-receipts | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/config/activation-receipt` | 已移除 | POST /api/v1/moho/config/activation-receipt | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/guild/inventory` | 已移除 | GET /api/v1/moho/guild/inventory | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/guild/plan` | 已移除 | POST /api/v1/moho/guild/plan | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/guild/apply` | 已移除 | POST /api/v1/moho/guild/apply | 前端零引用（generated client 已删）+ v1 等价 real |
| GET | `/api/social/disclosure-audit` | 已移除 | GET /api/v1/moho/social/disclosure-audit | 前端零引用（generated client 已删）+ v1 等价 real |
| POST | `/api/auth/login` | 保留 deprecated | POST /api/v1/auth/login | bootstrap 例外，README/authFlow 引用 |
| POST | `/api/auth/session` | 保留 deprecated | —（master token 换 session，无 v1 等价） | bootstrap 例外，README/authFlow 引用 |
| POST | `/api/auth/bootstrap/session` | 保留 deprecated | —（master token 换 session，无 v1 等价） | bootstrap 例外，README/authFlow 引用 |
| GET | `/api/setup/status` | 保留 deprecated | GET /api/v1/auth/setup-status | bootstrap 例外，README/authFlow 引用 |
| POST | `/api/setup/init` | 保留 deprecated | POST /api/v1/auth/setup | bootstrap 例外，README/authFlow 引用 |

后续：保留面何时删，取决于 v1 confirmation 发行口、ops/chat-log 与
semantic/index 的 v1 等价、以及公开文档端点的外部调用确认；在此
之前不再新增旧 /api 路由。
