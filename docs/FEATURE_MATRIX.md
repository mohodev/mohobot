# MohoBot 功能现状矩阵

最后核对：2026-12-13（docs-final2 终刷，最终基线 `b7b5108`）
核对对象：当前重建分支代码、API 路由策略、WebUI 导航与自动化测试。
用途：这是当前功能状态的事实来源；历史审计文档保留历史上下文，不再代表当前代码状态。

状态定义：
- **已实现**：当前代码中存在实现，并有对应测试或可核对的 API/UI。
- **基础已实现**：核心流程存在，但覆盖范围、自动化、可观测性或生产恢复语义不完整。
- **未实现**：当前仓库没有对应的产品级实现。
- **平台专属**：只适用于特定消息平台，不要求所有 Adapter 都模拟相同行为。

## Runtime 与消息

| 能力 | 状态 | 当前实现 | 差距 / 后续 |
|---|---|---|---|
| Discord Gateway | 已实现 | `src/discord/`、`discord.js`、出入站投递状态与聊天日志 | 继续作为第一优先级，不能因多平台抽象而回归 |
| Console Gateway | 已实现 | `src/discord/console.ts`、离线完整管线测试 | 维持为平台无关测试入口 |
| 多 Bot Runtime | 已实现 | `src/bot/runtime.ts`、Supervisor、Bot 热重载 | 继续压测 7–8 个角色 Bot + 管理 Bot |
| 统一消息 Pipeline | 已实现 | `pipeline.ts` 编排；上下文、工具循环、回复交付、流式缓冲、限流、提示词和命令 token 已拆为独立模块 | 主编排文件仍有 1,142 行；管理命令/Persona A-B/若干策略仍可继续拆分，行为边界见 `docs/PIPELINE.md` |
| 上下文压缩 | 已实现 | Session rolling summary、Summarizer | 继续补长对话和异常恢复测试 |
| 消息编辑/删除同步 | 已实现 | MessageSync tombstone、memory deletion coordinator | 检查所有派生画像/向量记录的来源追踪 |
| 本地 WebChat 产品页 | 未实现 | 当前只有管理员 Debug Chat（`POST /api/debug/chat`） | 建立独立会话、历史、流式通信和用户身份模型 |

## 人格、关系与记忆

| 能力 | 状态 | 当前实现 | 差距 / 后续 |
|---|---|---|---|
| 角色档案 / Prompt | 已实现 | `src/characters/`、导入、版本与 CRUD API/UI | 增加版本对比、预览与回滚体验 |
| 情绪与关系阶段 | 已实现 | `src/emotion/`、AffinityStore | 观察衰减、来源解释与运营界面 |
| Persona A/B | 已实现 | `src/pipeline/persona-ab.ts` | 完善样本管理和版本化结果 |
| 角色互聊 | 已实现 | CrossChatRunner、轮次/超时/重复控制 | 继续强化预算和可追溯性 |
| Semantic Memory | 已实现 | Embedding/Rerank、scope 隔离、治理 API | 混合召回、向量后端可插拔与评测 |
| Expression Memory | 基础已实现 | 规则提取、审核、删除、回收站、导出 | 更丰富的候选生成、语境召回和审核体验 |
| Jargon / 群体黑话学习 | 基础已实现 | `src/memory/jargon-memory.ts`、群体样本、来源/共享组和候选审核 | 缺少向量召回与稳定的语境选择 |
| 记忆隐私与删除 | 已实现 | scope、provenance、tombstone 与删除 sink | 继续做跨数据域删除验收 |
| 好感度持久化 | 已实现 | `affinity:records` 写入 SQLite；旧 JSON 只读导入 | 多实例冲突通过 SQLite CAS；保留迁移源备份 |

## 模型、工具与插件

| 能力 | 状态 | 当前实现 | 差距 / 后续 |
|---|---|---|---|
| OpenAI-compatible Provider | 已实现 | `src/ai/openai-compatible.ts`、Provider registry | 原生协议适配器可按真实需求增加 |
| 多模型路由 / fallback | 已实现 | MultiProviderRouter、task lane、circuit breaker | 增加可解释的路由 trace 与基准评测 |
| Model Catalog / Health / Usage | 已实现 | `src/ai/`、model-catalog 插件、Model Operations | Provider 配置体验和自动化回归继续完善 |
| OpenCode CLI | 已实现 | `src/ai/opencode-cli.ts` | 明确 CLI Agent / Provider / ACP 的契约边界 |
| LLM Tool Calling | 已实现 | ChatToolRegistry、有界轮次和 allowlist | 扩展工具结果审计、超时与取消 |
| MCP | 已实现 | stdio/HTTP transport、权限、审计、viewer bridge；默认关闭；Vue Dashboard（AstrBot 移植版）有策略/Server/工具/脱敏审计视图，`/api/v1/mcp/*` 11/11 real 且 servers CRUD/enable/disable live 生效、ModelScope sync 真实现（token 不落盘），调用受 `mcp.call` RBAC + nonce + MCP tool policy 约束 | 新 UI 仍需补更多异常状态和 schema 表单体验；ModelScope 真账号未实测 |
| ACP | 已实现 | `src/acp/` | 兼容性和恢复/取消行为继续完善 |
| Operator Agent | 已实现 | 受控诊断/写操作暂存/确认，独立权限平面 | 增加工具执行 trace UI 和更细能力范围 |
| 本地插件 | 已实现 | `plugins/<id>/plugin.json`、热加载、生命周期回收 | SDK 文档、manifest schema、兼容性契约 |
| 扩展注册表 | 已实现 | Provider/Gateway/Storage/Memory 四类 registry | 更多适配器契约测试 |
| 插件市场/远程安装升级 | 基础已实现 | `/api/v1/plugins/market` 为 real 空集（无市场、AstrBot 市场插件为 Python 与 Node 插件不兼容）；github/url/zip 上传安装真落地并加载，install/git 受控 clone（https-only、SSRF 守卫、默认 disabled）真实现，plugin-sources 写面 4 条 degraded（无市场/index 消费者） | 完整市场/分发服务仍无；签名/来源/版本/权限/依赖/回滚设计未做，不能直接执行任意下载代码 |

## 平台与消息能力

| 能力 | 状态 | 当前实现 | 差距 / 后续 |
|---|---|---|---|
| Discord 原生交互 | 已实现 | Mention、DM、Thread/Forum、Slash/受限管理入口 | 优先保证现有行为不变 |
| Platform Adapter Contract | 基础已实现 | `src/platform/types.ts`、open platform ID、runtime-scoped gateway registry、可选 guild capability | 仍需入站归一化 SDK、能力清单和真实 OneBot/QQ/WebChat adapter |
| Console | 已实现 | 纯文本终端入口 | 保留自动化验收用途 |
| OneBot v11 / QQ | 未实现 | 参考仓库中有 Python 实现，不属于当前项目 | 先做 Platform Adapter contract，再单独评估实现 |
| WebChat 平台 Adapter | 未实现 | 管理 API 的 Debug Chat 不等同于聊天 Gateway | 以统一消息 envelope 设计正式 WebChat |
| TTS / 语音通道 | 基础已实现 | `POST /api/v1/chat/tts` 与 transcriptions 真调 text_to_speech/speech_to_text provider（runtime 消费）；Discord 语音通道未做，媒体仍以附件/视觉/OCR/VLM 为主 | 语音通道需明确平台、后端和资源开销后再实施 |

## 自动化与沉浸状态

| 能力 | 状态 | 当前实现 | 差距 / 后续 |
|---|---|---|---|
| World 状态机 | 已实现 | SQLite、事件来源链、信任/确认、phase、trace、replay、domain；读无本地缓存，写使用 CAS/retry | 后续压测高并发 tick 与 schedule 的重试公平性 |
| Device 状态 | 已实现 | SQLite、设备状态与习惯；读取直达 DB，transition 使用 CAS/retry，显式 save 拒绝 stale snapshot | 后续压测高并发 transition 与历史 JSON 导入冲突 |
| DailyLife | 基础已实现 | 规则回退与 World tick 接线 | 增强跨天一致性、任务取消和异常恢复 |
| Talk Governor | 基础已实现 | Quiet hours、topic relevance、focus lease、SQLite state | 主动消息队列和 Future Task 出站二次治理 |
| Future Tasks | 基础已实现 | SQLite、CAS claim、lease recovery、retry/uncertain、受限 handler | 扩展 handler 必须先做安全白名单和 owner scope |
| Discord 投递对账 | 已实现 | delivered/rejected/unknown、outbox、reconcile | 不承诺 exactly-once，继续做崩溃窗口测试 |

## Admin API 与 WebUI

| 能力 | 状态 | 当前实现 | 差距 / 后续 |
|---|---|---|---|
| Admin Auth / Setup | 已实现 | 首次部署、账号/口令、会话、临时令牌；TOTP setup/recovery real（RFC 6238 + 恢复码 + 登录第二因子） | 增加登录限流与 E2E |
| RBAC / Route Policy | 已实现 | `src/admin/rbac.ts`、`route-policy.ts`、审计、确认 nonce | 建立从路由到前端权限的自动契约校验 |
| Admin API | 已实现 | `server.ts` 统一处理 HTTP/auth/RBAC/Route Policy/nonce/audit；`api-router.ts` 协调；`api-routes/` 按 Models/Ops/Config-Users/Characters-MCP/Memory/Knowledge/World 拆分；OpenAPI 规范见 `docs/openapi.yaml`（全 spec 538 操作/433 路径，含 `/api/v1` 段 421 操作，由 `scripts/gen-openapi.mjs` 从注册表生成、CI `--check` 阻塞；旧 `/api` 段 117 操作逐字节保留），运行时经 `GET /api/openapi.json`（需登录）输出；v1 注册表 421 条（real 415/degraded 6/unsupported 0）、SDK 334 差集零、extra 87（moho 域 74 + 别名 13）、棘轮 6、degraded-all 兜底清零（最终基线 `b7b5108` 实测）；legacy `astrbot-v1.ts` 已删除、legacy 域清空 | 后续生成 TypeScript client、补逐个 response schema contract |
| 经典管理 WebUI | 已退场（历史） | 原生经典控制台与旧 React 控制台均已退场，`/` 由 Vue Dashboard 托管（见 CONSOLE.md） | 无回退入口；MohoBot 专属页已迁 v1（残余旧调用 1 处 + confirmation 发行），旧后端路由未删，退场标准见 ASTRBOT_PARITY.md |
| Debug Chat | 已实现 | 单次模型调试、权限门控 | 不能当作面向用户的本地聊天产品 |
| Model Operations UI | 已实现 | 模型健康、用量、fallback/circuit 事件等 | 增加筛选、时间区间和路由解释 |
| 插件管理 UI | 已实现 | Vue Dashboard 显示本地插件状态，`/api/v1/plugins*` 55/55 real（上传/github/url/git 受控 clone 安装+加载真、市场空集明示、extensions `registerHttpRoute`、source 绑定、log-level 真生效）；重载由 `plugin.reload` + nonce + 审计保护 | 缺完整市场、签名与回滚；git clone 真实远程仓库未实测（见 ASTRBOT_PARITY 未验证清单） |
| WebUI 新前端 | 已实现 | `dashboard/`：Vue 3 + Vuetify（AstrBot 移植版，2026-11-22 起取代旧 React 控制台——历史语境，React 版仅存于备份分支）；复用现有 Session Token（sessionStorage）、Admin API 与 RBAC；12 个 MohoBot 专属页面（世界、设备、记忆、表达/黑话、好感度、Bot、模型、会话、任务、用户、服务健康、调试聊天）+ AstrBot 基础页面；API client 由 OpenAPI 生成（`dashboard/src/api/generated/moho`）；确认流程经 `api/moho.ts` 的 `confirmed()`（输入“确认”→ 发 nonce → 带 `X-Admin-Confirmation` 头重放）；含首次部署向导；专属页已迁 v1（moho 域 74 条） | 补浏览器 E2E 与逐页 response schema；旧 `/api/*` 后端路由待外部调用方确认后分批删除 |
| 生成式 API Client | 已实现 | `dashboard/src/api/generated/moho` 由 `docs/openapi.yaml` 经 `@hey-api/openapi-ts` 生成并提交入库；`npm run generate:api` 可重生成 | 后续补逐个 response schema 与契约测试 |
| Skills（本地包 + Neo） | 已实现 | `/api/v1/skills*` 24/24 real：SKILL.md/zip 包落 `<DATA_DIR>/skills/`、文件读写、启停、prompt 注入（`skills.enabled` 默认开、只注入已启用 skill、按不可信数据包裹，脚本不执行）；Neo 9 条为本地候选/发布流水线（手动提交/inbox sync、evaluate/promote/rollback 真落盘，无远程 Neo 源） | 无远程 Neo 市场/自动生成 |
| Trace / Webhooks / Commands-Tools | 已实现 | trace 摘要历史（独立 SQLite、保留期设置、正文不落盘）；webhooks HMAC 签名回调；commands/tools 列表与 PATCH 真生效 | trace 仅摘要非 span 树；discord/admin 来源待接线 |
| Chat WS / IM 投递 | 已实现 | `chat/ws` + `unified-chat/ws` + `live-chat/ws`（语音管线：utterance 缓冲 STT→pipeline→TTS）真 WebSocket（与 SSE runs 同 dispatch/stop 语义，爬虫 101×3 真握手）；`POST /api/v1/im/messages` 经 Discord gateway 真投递（仅 Discord/文本）；ghproxy/pypi 测速真探测（只测量） | Discord 真网关、真实 STT/TTS provider 未实测 |
| Files 配额 | 已实现 | per-owner/全局字节配额（默认 2GiB/8GiB，`MOHO_FILES_QUOTA_*_BYTES` 可调，0=不限），超限 413 `quota_exceeded` | 配额按 finished+reserved 计，无 per-file 类型策略 |
| Provider runtime 消费 | 已实现 | chat/embedding/tts/stt/rerank/decision 均已 runtime 消费（embedding 为 knowledge chunk 向量索引+混合检索，decision 为 opt-in message planner 且 probe 真探活）；无 stored-only 类型 | 真 provider（TTS/embedding/decision 等）未用真实凭据实测 |
| 浏览器 E2E | 未实现 | 主要是 API/contract/单元测试 + Dashboard jsdom 组件测试 | Playwright 覆盖登录、配置、聊天、角色、插件和危险确认 |

## 非功能要求（重建期间不得退化）

1. 默认单进程轻量运行；不要为模块边界而引入微服务。
2. SQLite 是内置持久化真相源；旧 JSON 只允许作为只读迁移输入，不得新增写路径。
3. 角色聊天面与 Operator/Admin 控制面严格隔离；模型工具使用最小 capability。
4. 高风险操作保留二次确认和审计；插件是进程内可信代码，不得宣称为安全沙箱。
5. Discord 行为和现有配置/数据库必须保持兼容；所有数据迁移都可预检、备份和回滚。
6. “已实现”必须同时满足实现、权限、持久化、异常处理和测试，不以页面文字或 TODO 完成为依据。

## 当前质量基线

2026-12-13 最终基线 `b7b5108` 实测（docs-final2 终刷）：

- 三个生成脚本 `--check` 全绿（barrel/degraded/openapi，注册表 421
  = real 415 / degraded 6 / unsupported 0、棘轮 6、degraded-all 0、
  SDK 334 差集零、extra 87）；CI 三 job 全部阻塞、无
  continue-on-error，`npm run verify` = typecheck + scan-secrets +
  dashboard:typecheck + dashboard:test + vitest 全量；
- acceptance 爬虫（`scripts/acceptance-check.mjs --json`）爬 421
  路由复跑 **PASS**：passed=209 / acceptable=212 /
  **failedRoutes=0**，real 415 条 success 205 / acceptable 210，
  payload fixtures 22/22，WS 101×3（chat/unified-chat/live-chat
  真握手验证）；
- 后端 vitest 全量与 `dashboard:test` 未在本包复跑。历史数字：
  392 路由基线 vitest 217 文件 / 1858 用例全绿
  （acceptance-final，2026-12-12）、`f811940` 基线
  `dashboard:test` 180/180，均不代表最终基线实测。
  （更早历史：363 基线 vitest 1844 用例 4 红、爬虫
  failedRoutes=5，已过期。）
- 未验证/待决策：docker build 未实测、Maritime 平台待确认、
  t2i PNG 光栅化决策、AstrBot 参考版本未 pin、人格 prompt 许可、
  真实外部服务（Discord/TTS/STT/embedding/decision/ModelScope/
  镜像站/插件远程安装/git clone）未实测、bridge multipart 上传
  confirmation 限制、push 待用户指令（详见 ASTRBOT_PARITY
  未验证清单）。

（历史：2026-11-14 曾验证旧 React Dashboard 2 个测试文件 8 用例等，
该前端已退场，数字不再代表现状。）

后续重构必须以最新一次完整验证结果更新此处，不将历史数字作为永久保证。
