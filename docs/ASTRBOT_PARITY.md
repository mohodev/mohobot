# AstrBot parity 现状（Discord 精简版）

核对日期：2026-12-12（第二轮刷新），基线提交 `5855954`（integration）。
数字为该基线实测（tsx import 注册表计数 + 三个 gen `--check` + acceptance 爬虫）；
并行包落地后数字会变，更新时请连同基线 commit 一起改。
本文数字均按该提交的代码逐项核对；与代码不一致时以代码为准，并请顺手修本文。

目标：MohoBot 控制台与 AstrBot **外观、交互、导航、路由、API 形状**尽量无差别；
后端只支持 Discord 平台（不做 QQ/OneBot/WebChat 平台适配）。
不在范围：插件市场/远程安装升级、TOTP、联网更新流、stats 上报等——前端保留
AstrBot 入口，后端以 degraded 形式诚实降级（读返回空状态、写返回显式错误，
不假装成功），见下文棘轮。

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

wire2 全域接线已落地：生成 barrel `src/admin/v1/domains/index.ts` 注册全部
域文件 + `degraded-all.ts` 兜底。基线 `5855954` 实测（tsx import
`domains/index.ts` 的 `routes` 计数）：

- **注册表 344 条 = real 220 / degraded 123 / unsupported 1**
  （transport：json 312、sse 5、multipart 12、ws 3、binary 12）。
- **SDK 差集零**：生成 client 334 个操作全部已登记（334/334，
  acceptance 爬虫 `sdk.missing=0`）；注册表比 SDK 多 10 条为 MohoBot
  自有/别名路由。其中 20 条 SDK 路由尚无域实现、由生成的
  `degraded-all.ts` 以 degraded 兜底（`gen-degraded-all --check` 输出
  `sdk=334 degraded=20 ratchet=124`）。
- **棘轮 124**（`src/admin/v1/degraded-ratchet.json` count=124，
  expires 2027-01-31）= 全部 degraded 123 + unsupported 1，只许缩小。
- 三个生成脚本 `--check` 在本基线全绿（barrel / degraded / openapi，
  openapi v1 段 344 操作），且已在 CI contracts job 阻塞。

逐域（按路径首段实测，total = real/degraded/unsupported）：

| 域（路径首段） | total | real | degraded | unsupported | 备注 |
|---|---:|---:|---:|---:|---|
| plugins | 55 | 35 | 20 | 0 | 本地插件列表/详情/配置/上传安装+加载 real；市场/远程 git/url 安装、extensions、config-files 等 degraded |
| chat | 34 | 23 | 11 | 0 | 会话/threads/projects CRUD + 流式 runs real（见 ADMIN_API）；ws×3、transcriptions、configs、workspace 文件、views/workbench degraded |
| skills | 24 | 0 | 24 | 0 | 全 degraded |
| knowledge-bases | 20 | 15 | 5 | 0 | CRUD/文档/retrieve real；chunks 列表/删、import/import-url、PUT 更新 degraded |
| providers | 17 | 15 | 1 | 1 | embedding-dimension degraded；`POST providers/enabled` 为唯一 unsupported |
| bots | 14 | 14 | 0 | 0 | Discord-only 平台/网关，写路径真落盘 |
| backups | 14 | 14 | 0 | 0 | |
| provider-sources | 14 | 14 | 0 | 0 | |
| stats | 12 | 7 | 5 | 0 | first-notice、ghproxy/pypi 测速 degraded |
| files | 11 | 11 | 0 | 0 | 分片上传/文件 token |
| mcp | 11 | 10 | 1 | 0 | servers CRUD/enable/disable live 生效（免重启）；modelscope sync degraded |
| personas | 11 | 11 | 0 | 0 | |
| auth | 10 | 8 | 2 | 0 | TOTP setup/recovery degraded（不在范围） |
| conversations | 8 | 8 | 0 | 0 | |
| t2i | 8 | 0 | 8 | 0 | 全 degraded（不在范围） |
| config-profiles | 7 | 7 | 0 | 0 | |
| sessions | 6 | 2 | 4 | 0 | overrides/rules degraded |
| agent-configs | 5 | 0 | 5 | 0 | 全 degraded |
| cron | 5 | 5 | 0 | 0 | |
| plugin-sources | 5 | 0 | 5 | 0 | 全 degraded |
| updates | 5 | 0 | 5 | 0 | 联网更新流全 degraded（不在范围） |
| api-keys | 4 | 4 | 0 | 0 | |
| config-routes | 4 | 0 | 4 | 0 | 全 degraded |
| persona-folders | 4 | 4 | 0 | 0 | |
| session-groups | 4 | 0 | 4 | 0 | 全 degraded |
| system-config | 4 | 4 | 0 | 0 | |
| trace | 4 | 0 | 4 | 0 | 全 degraded |
| commands | 3 | 2 | 1 | 0 | PATCH degraded |
| logs | 3 | 3 | 0 | 0 | history/export/live(SSE) 全 real |
| tools | 3 | 1 | 2 | 0 | enabled/permission PATCH degraded |
| bot-types | 2 | 1 | 1 | 0 | registration degraded |
| changelogs | 2 | 0 | 2 | 0 | 全 degraded |
| file | 2 | 2 | 0 | 0 | |
| im | 2 | 0 | 2 | 0 | 全 degraded（非 Discord 平台不在范围） |
| webhooks | 2 | 0 | 2 | 0 | 全 degraded |
| agent-runtimes / live-chat / pip / system / unified-chat | 各 1 | 0 | 1 | 0 | 全 degraded（system/restart 亦 degraded，不假装重启） |

全 real 的域：api-keys、backups、bots、config-profiles、conversations、
cron、file、files、logs、persona-folders、personas、provider-sources、
system-config。全 degraded 的域多为明确不在范围项（市场/远程安装、TOTP、
联网更新、skills、t2i、trace、非 Discord 平台），读返回空状态、写返回
显式错误，不假装成功。

## 旧 /api（非 v1）退场标准

现状（基线 `5855954` 实测）：`src/admin/route-policy.ts` 手写
`BASE_ROUTE_POLICIES` 108 条旧 `/api/*`（与从 v1 注册表派生的策略拼接）；
MohoBot 专属页（`dashboard/src/views/moho/`）与 `dashboard/src/api/moho.ts`
仍在用旧接口（`/api/admin/users`、`/api/affinity/adjust`、`/api/memory/*`、
`/api/ops/sessions`、`/api/tasks/*`、`/api/bots/*`、`/api/models*` 等），
`POST /api/confirmations` 是 confirmation nonce 的签发口（前端自动补 nonce
与 API-key 通道都依赖它，见 ADMIN_API）。
进展：v1 侧已全域接线（上表），旧接口退场（old-api-retire）并行推进中；
本文只记录本基线可核实状态——旧策略仍 108 条、专属页仍走旧接口，
尚无整域删除落地。退场完成前不要按「已迁移」写文档。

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
- 基线 `5855954`（2026-12-12）实测：`dashboard:test` 165/165 过；
  三个 gen `--check` 全绿（CI contracts 阻塞）；acceptance 爬虫爬 344 路由
  passed=203 / acceptable=92 / failed=49，payload fixtures 16/16 过
  （失败项为已知收口中问题，CI 中 acceptance 暂非阻塞）；
  后端 vitest 在 CI 暂非阻塞（待全量复核后转阻塞），本地 `npm run verify`
  阻塞集 = typecheck + scan-secrets + dashboard:typecheck + dashboard:test。
