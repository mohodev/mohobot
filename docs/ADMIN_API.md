# Admin API module boundaries

核对日期：2026-12-13（v1 注册表部分见文末，最终基线 `b7b5108`）。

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

核对日期：2026-12-13（docs-final2 终刷，最终基线 `b7b5108`）。parity
域清单与剩余 degraded 6 条逐条归类见
[`ASTRBOT_PARITY.md`](ASTRBOT_PARITY.md)。全域接线已落地：注册表
421 条（real 415 / degraded 6 / unsupported 0），SDK 334 操作差集零、
extra 87（moho 域 74 + 其余别名 13），OpenAPI v1 段 421 操作
（全 spec 538 操作 / 433 路径），棘轮 6、degraded-all 兜底 0
（均为该基线实测：gen 脚本静态提取 + 三个 `--check` 全绿 +
acceptance 爬虫 PASS，failedRoutes=0，见 ASTRBOT_PARITY 验收节）。
legacy 形状兜底 `src/admin/astrbot-v1.ts` 已删除、legacy 域已清空
（`domains/legacy.ts` 注册 0 条）；旧 `/api` 迁移的 v1 侧完成
（moho 域 74 条全 real），旧后端路由一条未删。
新能力一句话：skills 本地包 + Neo 本地候选/发布流水线真实现、
trace 摘要历史、webhooks HMAC 回调（签名格式见 [WEBHOOKS.md](WEBHOOKS.md)：GitHub 式 X-Hub-Signature-256 标准头 + Moho 头兼容）、三条 chat WS（chat/ws +
unified-chat/ws + live-chat/ws 语音管线真 WebSocket）、TTS
（chat/tts）、embedding（knowledge chunk 向量索引+混合检索、维度
真测）、decision（opt-in message planner，probe 真探活）、
ModelScope MCP sync、im/messages Discord 真投递、ghproxy/pypi
真测速（只测量）、commands/tools PATCH 真生效、plugins 市场空集 +
github/url/上传/git 受控 clone（默认 disabled）安装 real +
extensions（`registerHttpRoute`）+ source 绑定 + log-level 真生效、
chat views actions/outcome、TOTP setup/recovery（RFC 6238 +
恢复码 + 登录第二因子）、updates/core+dashboard 与 system/restart
（opt-in 受控，默认拒绝）、files 字节配额；provider 类型
chat/embedding/tts/stt/rerank/decision 均已 runtime 消费，
无 stored-only 类型。剩余 degraded 6 条全部有意诚实 degraded
（plugin-sources 写面 4、bot-types registration 1、pip/install 1），
均明确错误 + 替代路径。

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
保留的 deprecated 旧 `/api/*`（16 操作，见 OLD_API_RETIREMENT.md）保持 `{ ok, ... }` 形状并带 `Deprecation: true` 头：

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
  该文件已清零（最终基线 `b7b5108` 实测 `degraded=0`，只剩空清单）：
  剩余 degraded 全部是域文件内显式标注。
- `src/admin/v1/degraded-ratchet.json` 是棘轮清单（最终基线
  `b7b5108` count=6 = degraded 6 + unsupported 0，
  expires 2027-01-31；历史 322 → 243 → … → 44（363 基线）→
  40（392 基线）→ 31 → 8 → 6）：
  degraded/unsupported 数量**只许缩小**；域实现一条、重跑生成脚本，
  清单就少一条。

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

**语义先说清：v1 的 confirmation 不是人工确认，也不是安全审批。**
AstrBot 页面不懂这套流程，前端 http 拦截器会自动领取 nonce 并补齐
（见下），整个过程没有人看过、批过这次操作；任何持有有效 session
或 scope 覆盖目标路由的 API key 的调用方，也都能直接
`POST /api/confirmations` 程序化领 nonce。因此不要把
「带了 confirmation nonce」当作「管理员已确认/已批准」的证据，
它不抬高权限门槛，安全边界仍是认证 + RBAC/API-key scope + 审计。
nonce 本身的真实作用是绑定与防重放：服务端把 nonce 绑在
principal + permission + method/path + payload 摘要上，单次消费、
短 TTL（session 5 分钟、API key 60 秒），使一次签发不能被挪用到
别的操作、别的主体或改过的请求体上，也不能重放。防误触只来自
页面自身的确认对话框，以及 MohoBot 专属页/旧 `/api/*` 写操作
`confirmed()` 的人工输入「确认」流程（`dashboard/src/api/moho.ts`，
该路径带已有 header，拦截器跳过自动补齐）；AstrBot v1 页面没有
这层人工环节。机制保留不变，变的只是文案不把它包装成安全确认。

服务端 confirmation 链不因 v1 放宽：confirmation 路由仍要求
`x-admin-confirmation` nonce（绑定 method+path+body）。AstrBot 页面不懂
这套流程，由前端 http 拦截器自动补齐（`dashboard/src/api/http.ts`，
仅 `/api/v1` 写请求）：

1. 首次命中 409 confirmation 错误时，拦截器 `POST /api/confirmations`
   领取 nonce，记住该 method+path 需要 confirmation；
2. 带 nonce 重试原请求一次；之后同路由预先领 nonce 再发；
3. 第二次仍失败则原样抛给页面——不无限循环、不关闭 confirmation。

专属页的 v1 写操作由页面显式两步确认（`dashboard/src/api/moho.ts`
的 `confirmed()`，目标为 v1 路径）。因此 `POST /api/confirmations` 在
v1 等价签发口出现前是保留接口，见 parity 文档的旧 /api 退场标准。
已知限制（bridge multipart 上传 confirmation）：前端自动补 nonce
只能绑定 JSON object 请求体，FormData/二进制无法按 object 绑定
（`dashboard/src/api/http.ts` 的 `confirmationBody` 返回 null），
multipart 上传类 confirmation 路由在浏览器侧不会自动补 nonce、
会看到原始 409；服务端 multipart digest confirmation 链本身可用，
该限制待前端/bridge 侧解决。

### Confirmation 的 API-key 通道

API key（`moho_sk_` 前缀，`src/admin/v1/domains/apikeys-store.ts`）只对
`/api/v1/*` 有效：认证为 `apikey:{id}` principal（viewer 角色），授权按
scope 而非角色（`apiKeyScopesFor`），无 scope 映射的管理路由直接 403；
旧 `/api/*` 一律不认 API key，唯一例外是 confirmation 签发口：

- `POST /api/confirmations` 带 `Authorization: Bearer moho_sk_...` 时走
  `#issueApiKeyConfirmation`（`src/admin/server.ts`）：目标必须是 v1 路由
  且 key 的 scope 覆盖该路由（与写请求本身同一判定），否则 403
  （`api keys may only confirm v1 routes` / `forbidden: api key scope`）；
  旧 `/api/*` 目标保持 session-only。
- 签发的 nonce 与 session 版同为单次、绑定 method+path+body，但 TTL 更短
  （60s）；消费时 scope 已校验的 apikey principal 以 `scopeAuthorized`
  通过 confirmation 链，不要求 viewer 角色过 `can()`。
- 每次签发尝试（成功/拒绝）都以 apikey id 写审计。

### API key 读写分级（access）

scope（bot/provider/persona/…）只分领域，不分读写；读写由与 scope 正交的
`access` 字段分级，服务端强制：

- 创建 `POST /api/v1/api-keys` 可传 `access: 'read' | 'write'`，
  **省略默认 `'read'`（最小权限）**；非法值 400。dashboard 创建表单有
  读写选择器，默认只读，选可写有警告。
- `'read'` key 只能调读路由，调写路由一律 403（`forbidden: api key
  scope`），包括为写路由领 confirmation nonce。判定按注册表元数据
  （`risk` + RBAC `permission`，见 `isWriteRoute`），不只看 HTTP 方法：
  GET 的 chat/ws、chat/sessions/new 是写；POST 的 conversations/export、
  dry-run 等纯读查询仍可读；PUT/PATCH/DELETE 恒为写。access 是上限：
  只读 key 即使带 `config:edit_admin`/`chat:admin` 也写不了。
- `'write'` key 在其 scope 内可读可写（仍受 confirmation 等既有链约束）。
- **存量 key 兼容**：分级前创建的 key 在 `api-keys.db` 里 `access` 为
  NULL，迁移只加列不改行；这类 key 保持原有可写行为，列表/创建响应以
  `access: 'write', legacy: true` 标注，dashboard 显示「旧版·可写」。
  建议轮换：吊销旧 key，按实际需要重建只读或可写 key。新 key 一律存
  显式 access，不再产生 legacy。

### Logs live（SSE）

`GET /api/v1/logs/live` 为 real SSE（`transport: 'sse'`，`logs.read`）：
数据源是进程内 LogBuffer，未接线时显式 501（不假装空流）。事件形状
`id: <seq>\ndata: <JSON 条目>\n\n`（条目含 time/level/component/message
等 AstrBot 形状字段）；支持 `?after=<seq>` 或 `Last-Event-ID` 续传、
`level`/`component` 过滤；buffer 淘汰造成跳号时先发 `: gap:` 注释行，
空闲发 `: keep-alive` 心跳。`logs/history`（json）与 `logs/export`
（binary）同为 real。

### Chat 流式 runs 事件形状

`POST /api/v1/chat` 创建 run 并以 SSE 流式返回，断线后可
`GET /api/v1/chat/runs/{run_id}/stream` 续看（先 `run_snapshot` 快照、
再后续事件）。事件为 `{ type, data?, chain_type?, message? }` 形状，
主要 type：`run_started`、`user_message_saved`、`plain`（流式文本增量，
`chain_type: 'reasoning'` 为推理增量）、`agent_stats`、`break`、
`follow_up_captured`、`message_saved`、`complete`、`error`
（`data: { code, message }`，如 provider 不可用显式报错不伪造回复）、
终结事件 `end`（`data: { run_id, status }`）；工具调用/视图/媒体事件按
前端形状透传。实现见 `src/admin/v1/domains/chat-runs.ts`。

### Maritime 契约端点（根路径，非 /api）

Maritime 是兼容目标（主部署为本地常驻 Node 进程，见 DEPLOY.md）。
以下端点挂在 admin 端口根路径、静态 WebUI 与 `/api` 之前
（`src/admin/maritime.ts`，分发在 `server.ts`）：

| 端点 | 鉴权 | 说明 |
|---|---|---|
| `GET /health` | 无 | 最小 `{status:"ok"}`，无副作用（不写审计、不触发 wake） |
| `GET /readyz` | 同 /chat 门 | 就绪探针 |
| `POST /chat` | token 或 loopback | 正式 MessagePipeline 入口（非 debug-chat 旁路）；`context` 字段只为契约兼容接收后丢弃，不落盘/不进 prompt；无 runner 时 503 不伪造回复；按 peer 与会话队列限流 |
| `GET /schedules` | token 或 loopback | 由 FutureTask 派生的调度清单 |

鉴权门：配置了 token（`MOHO_MARITIME_CHAT_TOKEN` 或注入选项）时须带
`x-maritime-token` 或 `Authorization: Bearer`；未配置时仅 loopback
peer 放行，非 loopback 返回 503 说明缺配置（不静默开放烧模型额度）。
已鉴权的 `/chat`、`/schedules` 命中会触发 `onWake`（maritime 调度模式
下唤醒 FutureTaskRunner.pollOnce）。
