# 功能默认开关审查（21 项）

原则：无外部依赖、无危险、开箱有益（或显式动作才是 opt-in、默认开只是
去掉第二道隐藏门）的改默认开；有模型费用、外部服务、被动采集、对外
发布或危险面的保持默认关，但必须在 dashboard 可见可开，或明确标注
需改的配置项。代码默认值由 `src/config/defaults.test.ts` 锁定，
per-bot 目录在 `src/config/features.ts`（dashboard 机器人页「功能开关」
卡与 `GET /api/v1/bots` 的 `features` 投影同源）。

## 改为默认开（4）

| 功能 | 配置 | 理由 |
|---|---|---|
| 歌曲库 | `songs.enabled` | 本地索引纯 CPU 匹配；库为空（未 `?同步歌曲`）时不注入任何内容。同步本身仍是显式管理命令。 |
| 知识库检索 | `knowledge.enabled` | 开了也不注入：只有管理员在知识库页绑定到本 bot/角色的库才检索。绑定即 opt-in，旧默认让绑好的库 silently 不生效。 |
| Skills 注入 | `skills.enabled` | 只注入已安装且已启用的 skill 摘要（不可信数据包裹，脚本永不执行）；无 skill 时无注入。安装+启用即 opt-in。 |
| Talk Governor | `social.talkGovernor.enabled` | 子开关关时只约束主动发言的预算/冷却，不影响 @、私聊、群问题；主动发言本身仍默认关，开了它护栏已在位。 |

## 保持默认关，dashboard 可开（11）

机器人页「功能开关」卡逐 bot 开关（写回 `data/config/bots/<id>.yaml`，
热重载生效）；MCP 在扩展页 MCP Servers 开关。

| 功能 | 配置 | 保持关的理由 | 开启入口 |
|---|---|---|---|
| 情感/好感度 | `emotion.enabled` | 每轮多一次模型分析调用（费用+延迟） | 功能开关卡；好感度页看数据 |
| Message Planner | `messagePlanner.enabled` | 多一次模型调用且可能压掉本该回的发言 | 功能开关卡 |
| 决策 Provider | `messagePlanner.useDecisionProvider` | 上下文发外部 decision 端点；需先配 decision 供应商条目 | 功能开关卡 + 供应商页 |
| 黑话记忆 | `jargonMemory.enabled` | 被动扫描存储群聊消息候选词与例句 | 功能开关卡；黑话页审核 |
| 主动参与群聊 | `social.proactiveParticipation` | 没人 @ 也发言，费用+打扰 | 功能开关卡 |
| Governor 约束群问题 | `social.talkGovernor.governRoomQuestions` | 可能压掉正常回答 | 功能开关卡 |
| Governor 约束同伴互聊 | `social.talkGovernor.governPeerBanter` | 同上（peer bot） | 功能开关卡 |
| Discord 状态投影 | `presence.enabled` | 活动状态对外发布 | 功能开关卡 |
| AI 工具调用 | `ai.tools.enabled`（bot 级覆盖） | 模型可调用已注册工具且强制非流式；工具另有 commands/tools 策略门 | 功能开关卡 |
| 媒体/vision/OCR | `media.enabled` + `media.vision/ocr.enabled`（bot 级覆盖） | 下载附件+外部 API 费用；密钥走 `apiKeyEnv` 环境变量 | 功能开关卡三开关 |
| MCP 客户端 | 全局 `mcp.enabled` | spawn/连接外部 server 进程 | 扩展页 MCP Servers |

流式回复 `ai.stream`（默认关，供应商兼容性不一）也在功能开关卡提供
bot 级覆盖；全局开关是配置档案页 `streaming_response`。

## 保持默认关，需 YAML 配置（3）

功能开关卡只读展示并标注配置项，不提供裸开关：

| 功能 | 配置 | 原因 |
|---|---|---|
| 管理员人格 | `admin.enabled` + `admin.userIds`/`guildIds` | 只开开关会让「Bot 管理」角色名在所有服务器生效，必须同时写 allowlist（见 `data/config/bots/main.yaml` 模板注释）。 |
| Persona A/B | `personaAb.enabled` + `personaAb.testPromptFile` | 未设挑战者 prompt 时开了也不运行；评测约多两次模型调用。 |
| demo extension | 全局 `extensions.demo: true` 或 env `MOHO_DEMO_EXTENSION=1` | 示例 provider/gateway/storage/memory 不应常驻生产注册表；见下。 |

## demo extension

`extensions/demo-extension.ts`（echo-upper provider、webhook gateway、
jsonl storage、keyword memory）默认**不加载**，启动日志会明示跳过及
开启方式。开启后在 bots 启动前、storage 创建前加载，所以
`storage.driver: jsonl` 也能真正选上。操作者自己放进 `extensions/`
的模块不受影响，照常加载（放文件即 opt-in）。判定逻辑
`src/core/extension-gate.ts`。

## 不计入 21 项的安全默认

`storage.allowEphemeralFallback: false`（SQLite 失败时 fail closed，
不静默降级丢数据）与 `supervisor.crashOnUnhandled: false`（未处理
rejection 记录后继续）是安全/韧性默认，不是功能开关，保持不变，
也不提供 dashboard 开关。
