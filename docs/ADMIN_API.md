# Admin API module boundaries

核对日期：2026-12-12（v1 注册表部分见文末）。

## Request pipeline

所有管理 API 请求必须按以下顺序执行：

1. AdminServer 处理未初始化时的 Bootstrap、登录、Setup 状态和静态资源路由。
2. 提取 Session Token 并完成认证；未认证请求记录拒绝审计。
3. 通过 routePolicy(method, pathname) 查找领域权限、风险级别和是否需要二次确认；没有 policy 的路由拒绝执行。
4. 使用 RBAC 检查 principal 权限。
5. 对高风险操作校验/消费服务端确认 nonce。
6. 调用 AdminApiRouter 将请求分派至领域 handler。
7. 对允许/拒绝结果写入审计；异常按已知 HttpError 状态映射，其余异常做安全 500 响应。

**领域 handler 不负责认证、RBAC、确认 nonce 或审计入口。** 不允许为了方便在 handler 内加绕过 Route Policy 的独立 API。

## Modules

| Module | Responsibility |
|---|---|
| src/admin/server.ts | HTTP listener、Bootstrap/Login、认证、Route Policy、RBAC、nonce、审计、静态资源 |
| src/admin/api-router.ts | 组装 Router Context、传递 request context、按顺序委派领域 handler |
| api-routes/models.ts | Provider、Model Catalog/Health/Operations、Bot、Gateway 和本地插件重载 |
| api-routes/ops.ts | 管理动作、系统健康、Runtime metrics、结构化日志、会话/聊天记录、Operator 工具审计 |
| api-routes/config-users.ts | 配置发布、ACK/rollback/activation receipt、管理员账号 CRUD |
| api-routes/characters-mcp.ts | 角色 CRUD/import/cross-chat、MCP policy/tools/audit/call |
| api-routes/memory.ts | Semantic/Expression/Jargon memory 管理、审核、回收站、恢复、导出/导入 dry-run |
| api-routes/knowledge.ts | Knowledge Base、文档、搜索与绑定 |
| api-routes/world.ts | World、Future Tasks、Outbox reconcile、Device/Affinity、Guild plan |
| api-routes/helpers.ts | 无状态 query 参数解析与 Ops service guard |
| api-types.ts / api-errors.ts | ApiResult 与带 HTTP 状态的内部错误类型 |

## Compatibility and invariants

- API path、HTTP method、response body、RBAC permission string、Route Policy risk/confirmation 定义在此次抽取中不改变。
- 业务 service 仍通过依赖注入传入；Router 不创建第二套 auth、storage 或 audit 实例。
- 静态资源由 AdminServer 提供：Vue Dashboard 构建产物在 webui/，托管于 /（/dashboard/ 为别名）。
- 领域 handler 返回 undefined 表示未匹配，让后续 handler/404 继续处理；匹配的 handler 返回 ApiResult 或抛 HttpError。
- 新增 endpoint 必须同步增加 Route Policy、RBAC/permission test、AdminServer integration test、相应领域 handler 和 WebUI 状态。
- 不要让前端菜单隐藏取代服务端授权；不要在 handler 里信任前端传入的 principal/role。

## Verification

当前 AdminServer 集成测试覆盖登录/会话、RBAC、Route Policy、二次确认、审计、角色、MCP、记忆、知识库、World/Device、Guild 和任务管理。根 npm test 运行所有后端与 Dashboard 测试。

## /api/v1 注册表架构（AstrBot 适配层）

核对日期：2026-12-12（基线 `9b6e48b`）。parity 域清单见
[`ASTRBOT_PARITY.md`](ASTRBOT_PARITY.md)；注意该基线下域文件尚未接线进
注册表（barrel 只含 degraded-all + legacy），下述架构为代码现状，接线步骤
见 parity 文档文末。

### 单一事实源：defineRoute 注册表

- 每条 v1 路由在 `src/admin/v1/domains/<域>.ts` 里以
  `defineRoute({ method, path, action, permission?, risk, confirmation, auth, status, transport, handler })`
  字面量声明（`src/admin/v1/registry.ts`）。元数据必须保持字面量，
  生成脚本靠静态提取读它，不执行 handler。
- `defineRoute` 在 import 时校验并冻结：path 必须以 `/api/v1/` 开头；
  `risk: 'impact'|'dangerous'` 必须 `confirmation: true`；
  confirmation 必须有 permission 绑定 nonce；`auth: 'public'` 不得声明
  permission；`transport: 'ws'` 必须是 GET。校验失败直接抛错（域文件
  import 即失败，不会带病注册）。
- `status: 'real' | 'degraded' | 'unsupported'` 诚实标注实现程度；
  `transport: 'json' | 'sse' | 'ws' | 'multipart' | 'binary'`。
- 注册表 `createV1Registry` 对重复 method+path、重复 action 硬报错；
  匹配按静态段优先于 `{param}` 段，`{*_path}` 参数为 catch-all。
- Route Policy 不手写 v1 条目：`src/admin/route-policy.ts` 从注册表派生
  `V1_ROUTE_POLICIES`，与旧 `/api/*` 的手写 BASE 策略拼成 `ROUTE_POLICIES`，
  因此 v1 路由自动走同一条 认证 → RBAC → confirmation → 审计 链，
  无 policy 的路由照样拒绝（fail-closed）。

### Envelope

v1 统一信封（`src/admin/v1/envelope.ts`），只适用于 `/api/v1` 前缀，
旧 `/api/*` 保持 `{ ok, ... }` 形状：

- 成功：`{ status: 'ok', data }`
- 错误：`{ status: 'error', message, data: {} }`

handler 可返回裸值或 `{ status, body, headers? }`；框架
（`normalizeV1Result`）把非信封 body 自动包成成功信封，已是信封的透传；
binary/sse/ws 不包信封。

### Degraded 与棘轮

- 未实现路由用 `degradedRoute`（`src/admin/v1/degraded.ts`）注册：
  读操作返回形状正确的空状态（页面渲染为空，不报错），写/流操作返回
  显式错误信封（degraded 409 / unsupported 501），**禁止假装成功**。
- `domains/degraded-all.ts` 是生成文件：前端生成 client
  （`dashboard/src/api/generated/openapi-v1/sdk.gen.ts`，334 操作/249 路径）
  里未被域文件实现的每条路由都在此以 degraded 注册，保证前端调用不 404/403。
- `src/admin/v1/degraded-ratchet.json` 是棘轮清单（当前 count=322，
  expires 2027-01-31）：degraded/unsupported 数量**只许缩小**；
  域实现一条、重跑生成脚本，清单就少一条。

### 生成脚本（改域后必跑，--check 进契约测试）

```bash
node scripts/gen-domain-barrel.mjs   # 生成 domains/index.ts barrel（无运行时目录扫描）
node scripts/gen-degraded-all.mjs    # 重新生成 degraded-all.ts + 棘轮清单
node scripts/gen-openapi.mjs         # 重新生成 docs/openapi.yaml 的 /api/v1 段（旧 /api 段逐字节保留）
# 各脚本均支持 --check；v1-contract.test.ts 会跑三个 --check，stale 即红
```

新增/接线一个域的顺序：写域文件（字面量 defineRoute）→ 跑上面三个脚本 →
`npm run typecheck && npm test`。不要手改生成文件
（`domains/index.ts`、`domains/degraded-all.ts`、`degraded-ratchet.json`、
openapi.yaml 的 v1 段）。

### Confirmation 自动 nonce（前端）

服务端 confirmation 链不因 v1 放宽：confirmation 路由仍要求
`x-admin-confirmation` nonce（绑定 method+path+body）。AstrBot 页面不懂
这套流程，由前端 http 拦截器自动补齐（`dashboard/src/api/http.ts`，
仅 `/api/v1` 写请求）：

1. 首次命中 409 confirmation 错误时，拦截器 `POST /api/confirmations`
   领取 nonce，记住该 method+path 需要 confirmation；
2. 带 nonce 重试原请求一次；之后同路由预先领 nonce 再发；
3. 第二次仍失败则原样抛给页面——不无限循环、不关闭 confirmation。

旧 `/api/*` 写操作不走自动补齐，仍由页面显式两步确认
（`dashboard/src/api/moho.ts`）。因此 `POST /api/confirmations` 在
v1 等价签发口出现前是保留接口，见 parity 文档的旧 /api 退场标准。
