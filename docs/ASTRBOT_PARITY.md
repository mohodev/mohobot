# AstrBot parity 现状（Discord 精简版）

核对日期：2026-12-12，基线提交 `9b6e48b`（integration）。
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
- 版本接口：`GET /api/v1/stats/version` 与 `/stats/versions` 已在 legacy 域
  以 real 注册（返回 MohoBot 自身版本），stats 域有同名 real 实现待接线（见下）。

## /api/v1 域实现清单（域文件 vs 实际注册，务必区分）

⚠️ **接线未完成**：在 `9b6e48b`，`src/admin/v1/domains/index.ts`（生成 barrel）
只注册了 `degraded-all.ts` + `legacy.ts` 两份，实际注册表共 337 条
（real 15 / degraded 313 / unsupported 9）。下表各域文件里的实现**尚未进入
注册表**，运行时仍由 degraded-all 的空状态/显式错误应答。三个生成脚本的
`--check` 当前全部失败（barrel stale、degraded stale、openapi 因重复路由报错），
`v1-contract.test.ts` 因此红。接线是协调者合并各域包时的一步，见文末清单。

下表按域文件导出 `routes` 实测计数（account/auth 因 import 即抛错，为静态计数）：

| 域文件 | 路由 | real | degraded | 备注 |
|---|---:|---:|---:|---|
| account.ts | 9 | 7 | 2 | 账户+API keys；TOTP 两条 degraded。⚠️ import 抛错：`account.update` confirmation 无 permission |
| auth.ts | 6 | 6 | 0 | login/logout/setup-status/setup/me/account。⚠️ import 抛错：`v1.auth.setup` dangerous 未设 confirmation；且 `PATCH /api/v1/auth/account` 与 account.ts 重复注册 |
| bots.ts | 16 | 8 | 8 | Discord-only 平台/网关 |
| chat.ts | 31 | 18 | 13 | 含 ws；⚠️ 3 处 transport 写成 `websocket`，typecheck 报错（应为 `ws`） |
| config.ts | 11 | 11 | 0 | system-config/config-profiles/config-routes（+config-store.ts） |
| conversations.ts | 8 | 8 | 0 | |
| files.ts | 13 | 13 | 0 | +files-store.ts（分片上传/文件 token） |
| knowledge.ts | 20 | 15 | 5 | 知识库 CRUD/文档/chunks/retrieve |
| logs.ts | 3 | 2 | 1 | history/live(SSE)/export |
| mcp.ts | 11 | 8 | 3 | MCP servers |
| misc.ts | 84 | 25 | 59 | cron/backups/commands/tools/skills/session-groups/updates/t2i/trace 等收口；degraded 多为市场/联网类 |
| personas.ts | 15 | 15 | 0 | 人格+文件夹 |
| plugins.ts | 44 | 18 | 26 | 本地插件 real；市场/远程安装等 degraded |
| providers.ts | 29 | 29 | 0 | provider/provider-sources |
| stats.ts | 8 | 7 | 1 | version/versions/storage 等 |
| legacy.ts | 46 | 15 | 22（+9 unsupported） | 框架前既有 46 条，**已注册**，委托 `astrbot-v1.ts` |
| degraded-all.ts | 291 | 0 | 291 | 生成文件，**已注册**；域接线后应逐条退出 |

辅助文件 `apikeys-store.ts`、`chat-store.ts`、`config-store.ts`、`files-store.ts`
不导出 `routes`——但 `scripts/gen-domain-barrel.mjs` 目前会把它们也写进 barrel
的 import，接线前需先让生成脚本排除非路由文件（或给它们空 `routes` 导出）。

棘轮：`src/admin/v1/degraded-ratchet.json` 当前 count=322
（degraded-all 291 + legacy degraded/unsupported 31），expires 2027-01-31；
规则是只许缩小。域接线并重跑 `scripts/gen-degraded-all.mjs` 后该数字应大幅下降，
届时更新本文。

## 旧 /api（非 v1）退场标准

现状：`src/admin/route-policy.ts` 手写 BASE 策略约 110 条旧 `/api/*`；
MohoBot 专属页（`dashboard/src/views/moho/`）仍在用旧接口
（`/api/admin/users`、`/api/affinity/adjust`、`/api/memory/*`、
`/api/ops/sessions`、`/api/tasks/*`、`/api/bots/*` 等），
`POST /api/confirmations` 是 confirmation nonce 的签发口（前端自动补 nonce 依赖它）。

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

## 接线清单（协调者合并时执行，本文不代做代码改动）

1. 修 account/auth 的 defineRoute 校验失败与 `PATCH /api/v1/auth/account` 重复；
   修 chat 的 `websocket`→`ws` 与 misc/auth 的 typecheck 错误
   （2026-12-12 实测 `npm run typecheck` 6 个错误）。
2. 让 `gen-domain-barrel.mjs` 排除 `*-store.ts` 等非路由文件，重跑生成 barrel。
3. 重跑 `scripts/gen-degraded-all.mjs`（棘轮只许缩小）与 `scripts/gen-openapi.mjs`。
4. 三个 `--check` 全绿、`npm test` 全绿后，更新本文的注册表数字与棘轮 count。

## 验收

- 每个导航入口点开不报错、无死按钮、无裸 JSON 倾倒。
- 前端调用的 `/api/v1/*` 无 404/403：必须有 real 实现或显式 degraded 空状态。
- `npm test`（vitest + dashboard:test）与 `npm run typecheck` 全绿；
  2026-12-12 基线：dashboard:test 147/147 过；vitest 181/186 文件过
  （5 文件红，均与未接线/契约漂移有关）；typecheck 6 错误。
