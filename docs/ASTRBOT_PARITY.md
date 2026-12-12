# AstrBot parity 现状（Discord 精简版）

核对日期：2026-12-12（终刷），基线提交 `8bfaeb9`（pkg/docs-final 分支基点）。
数字为该基线实测（`scripts/gen-degraded-all.mjs` 的静态提取计数 + 三个 gen
`--check` + acceptance 爬虫 + `npm run dashboard:test` / 后端 vitest 全量）；
并行包落地后数字会变，更新时请连同基线 commit 一起改。
本文数字均按该提交的代码逐项核对；与代码不一致时以代码为准，并请顺手修本文。

目标：MohoBot 控制台与 AstrBot **外观、交互、导航、路由、API 形状**尽量无差别；
后端只支持 Discord 平台（不做 QQ/OneBot/WebChat 平台适配）。
不在范围：TOTP、联网更新流（core/dashboard 自更新）、pip 安装、进程内
重启、ghproxy/pypi 测速、Shipyard Neo skills、插件 HTTP extension 路由、
非 Discord 平台等——前端保留 AstrBot 入口，后端以 degraded 形式诚实降级
（读返回空状态、写返回显式错误，不假装成功），见下文棘轮 44 条归类。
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
域文件；`degraded-all.ts` 兜底已清零（生成文件只剩空清单）。基线
`8bfaeb9` 实测（gen 脚本静态提取 + acceptance 爬虫 registry 段一致）：

- **注册表 363 条 = real 319 / degraded 43 / unsupported 1**
  （transport：json 331、sse 5、multipart 12、ws 3、binary 12；
  272 条唯一 `/api/v1/*` 路径）。
- **SDK 差集零**：生成 client 334 个操作全部已登记（334/334，
  acceptance 爬虫 `sdk.missing=0`）；注册表比 SDK 多 29 条 extra，为
  MohoBot 自有/别名路由（auth/me、auth/account×2、bots restart、
  chat/tts、knowledge-bases search/bindings×4、providers/enabled
  (unsupported)、providers/default、providers/embedding-dimension (GET)、
  t2i/render、moho/* 16 条）。`gen-degraded-all --check` 输出
  `sdk=334 degraded=0 ratchet=44`：已无未实现 SDK 路由靠兜底登记，
  剩余 degraded 全部是域文件内显式标注。
- **棘轮 44**（`src/admin/v1/degraded-ratchet.json` count=44，
  expires 2027-01-31）= 全部 degraded 43 + unsupported 1，只许缩小。
- 三个生成脚本 `--check` 在本基线全绿（barrel / degraded / openapi，
  openapi v1 段 363 操作），且已在 CI contracts job 阻塞。

逐域（按路径首段实测，total = real/degraded/unsupported）：

| 域（路径首段） | total | real | degraded | unsupported | 备注 |
|---|---:|---:|---:|---:|---|
| plugins | 55 | 47 | 8 | 0 | 本地插件列表/详情/配置/上传+github/url 安装、市场空集（无市场、AstrBot 插件为 Python 不兼容）real；extensions×5、install/git、log-level、source degraded |
| chat | 35 | 28 | 7 | 0 | 会话/threads/projects CRUD + 流式 runs + transcriptions/tts real；ws、views×3、workspace 文件×3 degraded |
| skills | 24 | 15 | 9 | 0 | 本地 skill 包（SKILL.md/zip 上传、文件、启停、opt-in prompt 注入）real；Shipyard Neo candidates/releases 等 9 条 degraded（无对应子系统） |
| knowledge-bases | 20 | 20 | 0 | 0 | CRUD/文档/chunks/import/retrieve/bindings 全 real；embedding chunk 向量索引+混合检索已 runtime 消费 |
| providers | 18 | 18 | 0 | 0 | 全 real；旧别名 `POST providers/enabled` 已映射 PATCH 同一真启停 handler（saved/applied 明示）。provider 类型 runtime 消费：chat/embedding/tts/stt/rerank 均已接线，stored-only 只剩 decision（无调用点与协议） |
| moho | 16 | 16 | 0 | 0 | MohoBot 专属域（world/device/affinity/memory/jargon），registry-only extra |
| bots | 14 | 14 | 0 | 0 | Discord-only 平台/网关，写路径真落盘（停用单 bot 无 stop 能力，明确 409） |
| backups | 14 | 14 | 0 | 0 | 含分片上传/自动备份 |
| provider-sources | 14 | 14 | 0 | 0 | |
| stats | 12 | 8 | 4 | 0 | ghproxy/pypi 测速×4 degraded |
| files | 11 | 11 | 0 | 0 | 分片上传/文件 token；per-owner 与全局字节配额（默认 2GiB/8GiB，`MOHO_FILES_QUOTA_*_BYTES` 可调，超限 413） |
| mcp | 11 | 10 | 1 | 0 | servers CRUD/enable/disable live 生效（免重启）；modelscope sync degraded |
| personas | 11 | 11 | 0 | 0 | |
| auth | 10 | 8 | 2 | 0 | TOTP setup/recovery degraded（不在范围） |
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
| im | 2 | 1 | 1 | 0 | `POST im/messages` degraded（非 Discord 平台不在范围） |
| changelogs | 2 | 2 | 0 | 0 | |
| webhooks | 2 | 2 | 0 | 0 | webhook 平台回调真实现（bot 配置声明、HMAC 签名+时间戳校验） |
| agent-runtimes | 1 | 1 | 0 | 0 | |
| live-chat / unified-chat / pip / system | 各 1 | 0 | 1 | 0 | ws×2、pip/install、system/restart degraded（不假装重启/安装） |

全 real 的域（路径首段）：knowledge-bases、moho、bots、backups、
provider-sources、files、personas、t2i、conversations、config-profiles、
sessions、agent-configs、cron、api-keys、system-config、config-routes、
session-groups、trace、persona-folders、logs、commands、tools、file、
changelogs、webhooks、agent-runtimes。剩余 degraded 43 + unsupported 1
按卡点归类（与 `degraded-ratchet.json` 逐条对应）：

| 类别 | 条数 | 卡点 |
|---|---:|---|
| skills/neo | 9 | Shipyard Neo candidate/release 面无 MohoBot 对应子系统；本地 skill 包走 `/api/v1/skills` 真实现 |
| plugins + plugin-sources | 11 | extensions×5：PluginContext 无 HTTP 路由注册表；install/git、plugin-sources 写×4：无市场/index 消费者，存了不被消费（单插件 source 绑定已 real，update 真消费） |
| chat | 7 | views×3：插件不能发 view 卡、无 snapshot/revision 存储；workspace 文件×3：project workspace 目录未物化；chat/ws：流式走 SSE runs，ws 未做 |
| live-chat/unified-chat ws、im/messages | 3 | 非 Discord 平台不在范围 |
| stats 测速 | 4 | ghproxy/pypi test+speed 未做（无代理/索引测速需求） |
| updates/pip/system | 4 | core/dashboard 自更新、pip/install、system/restart 不在进程内做，走宿主机更新流（README「生产更新」） |
| auth/totp | 2 | TOTP 不在范围（无 UI 入口，直调显式 501） |
| bot-types/registration、mcp modelscope sync | 2 | Discord 无扫码/设备码注册流（409 带指引、明文 token 400）；ModelScope MCP 同步无对应面 |

读返回空状态或明确错误、写返回显式错误，不假装成功。

## 旧 /api（非 v1）退场标准

现状（基线 `8bfaeb9` 实测）：`src/admin/route-policy.ts` 手写
`BASE_ROUTE_POLICIES` 108 条旧 `/api/*`（与从 v1 注册表派生的策略拼接；
逐条处置与前端调用面计数见 `docs/OLD_API_RETIREMENT.md`，该文数字由
old-api 包维护）；
MohoBot 专属页（`dashboard/src/views/moho/`）与 `dashboard/src/api/moho.ts`
仍在用旧接口（`/api/admin/users`、`/api/affinity/adjust`、`/api/memory/*`、
`/api/ops/sessions`、`/api/tasks/*`、`/api/bots/*`、`/api/models*` 等），
`POST /api/confirmations` 是 confirmation nonce 的签发口（前端自动补 nonce
与 API-key 通道都依赖它，见 ADMIN_API）。
进展：v1 侧已全域接线（上表），MohoBot 专属域 `/api/v1/moho/*` 16 条
已落地、专属页分批迁 v1 中（见 OLD_API_RETIREMENT）；本文只记录本基线
可核实状态——旧策略仍 108 条、旧后端路由一条未删。退场完成前不要按
「已迁移」写文档。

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
- 基线 `8bfaeb9`（2026-12-12）实测：`dashboard:test` 180/180 过；
  三个 gen `--check` 全绿（CI contracts 阻塞）；acceptance 爬虫爬 363 路由
  passed=190 / acceptable=168 / failedRoutes=5，payload fixtures 19/20
  （失败：config-routes/t2i fixture 期望 not-applied 与现 applied 行为
  不符、providers/embedding-dimension 与 skills archive/files/file 的
  集合读需 query 参数、skills/batch 空写 400；CI 中 acceptance 暂非阻塞）；
  后端 vitest 全量 217 文件 / 1844 用例，1840 过、4 红（openapi-contract
  ×2、server、v1-server 的硬编码计数停留在旧基线，待并行包刷新），
  CI 中暂非阻塞；本地 `npm run verify` 阻塞集 = typecheck +
  scan-secrets + dashboard:typecheck + dashboard:test。
