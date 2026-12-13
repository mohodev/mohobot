# MohoBot 独有功能 WebUI 对照表

MohoBot 原后端独有、AstrBot 前端没有对应概念的功能，在 WebUI 的入口与状态可见性。
总入口：侧栏 **MohoBot** 分组 → **功能总览**（`/moho`），同组还有机器人运行（`/bots`）、
模型运营（`/models`）；人格域功能在「人格设定」工作区的二级页签（世界/设备/好感度/记忆/黑话）。

状态口径：**已有** = 本次盘点前已有页面/入口；**补齐** = 本次新增；
**后端未暴露** = 没有 API 可接，UI 明示并给出真实替代路径，不假装可用。

| 功能 | 页面 / 入口 | 状态 | 备注 |
|---|---|---|---|
| Discord runtime 管理（运行/网关/延迟/重连/每 bot 插件/重启） | `/bots` 机器人运行 | 已有（补侧栏入口） | 此前只有 Platform 页内链，侧栏找不到 |
| Guild 清单 / 规划 | `/bots` 下半部 | 已有 | 输入 botId+guildId |
| Guild 规划应用（apply） | `/bots` 规划结果区「应用规划」 | 补齐 | digest 校验 + 幂等键 + 输入「确认」 |
| Discord 广播 broadcast | `/moho` 顶部说明 | 后端未暴露 | 只能 Discord 内 `?广播`→`?广播确认`/`?广播取消` 两步；无 API |
| 世界 world（状态/日计划/tick/事件/日程信任） | `/persona/world` | 已有 | |
| 世界日程新建 / 演算 dry-run / 轨迹 trace | `/persona/world`「新建日程/演算」 | 补齐 | 新建强制 candidate；演算不落盘 |
| 设备 device | `/persona/device` | 已有 | |
| 好感度 affinity | `/persona/affinity` | 已有 | |
| 长期/情景记忆（列表/详情/删除/向量状态） | `/persona/memory` | 已有 | |
| 黑话 jargon 审核 | `/persona/jargon` | 已有 | 开关在 `/moho` 功能开关 |
| 表达记忆 expressions（审核/回收站/恢复/导出/批量删） | `/moho` 记忆治理 | 补齐 | 此前 API 无 UI |
| 语义记忆 semantic（回收站/恢复/导出/导入预检/批量删） | `/moho` 记忆治理 | 补齐 | 正式导入后端无端点，只有 import-dry-run 预检 |
| 社交决策干跑 behavior dry-run | `/moho` 社交决策干跑 | 补齐 | 规则层演算，不发送不落盘 |
| Talk Governor / Message Planner / decision provider 开关 | `/moho` 功能开关 | 补齐 | decision 供应商本身在「模型提供商」配；实时内部状态后端未暴露 |
| 主动参与 / 情绪 / 歌曲 / persona A/B / presence / 管理员人格等默认关功能 | `/moho` 功能开关 | 补齐 | 状态来自新增 `GET /api/v1/moho/features` 薄适配；切换写 bot 配置文件，热重载/重启生效 |
| 媒体/知识库/技能注入/AI 工具/重复防护/限流/会话持久化/上下文摘要开关 | `/moho` 功能开关 | 补齐 | bot 文件层口径，global 默认未合并（页面已标注） |
| Future tasks / interval 任务 | `/tasks` 未来任务 | 已有 | 新建/暂停/恢复/reconcile |
| Operator 工具清单 | `/moho` Operator/ACP/MCP | 补齐 | 审计在 `/data/sessions` |
| ACP | `/moho` 同上说明 | 后端未暴露（设计如此） | 编辑器拉起的 stdio 子进程 `npm run acp`，WebUI 不代启 |
| MCP 策略 / 审计 / 工具直调 | `/moho` 同上 | 补齐 | 服务器配置在 `/extension/mcp` |
| Admin 动作清单 / 扩展注册表 / debug 聊天能力 | `/moho` 同上 | 补齐 | |
| 角色批量导入 / 跨角色聊天 | `/moho` 角色面板 | 补齐 | 跨聊未注入时后端 409 如实报错 |
| 配置发布 publication（发布/ack/回滚/激活回执） | `/moho` 配置发布 | 补齐 | 未配置适配器时 null/409 如实显示 |
| Neo skills（候选/评估/晋升/发布/回滚/同步/载荷）+ 已安装技能启停 | `/moho` 技能包/Neo | 补齐 | 技能上传/文件编辑仍走 API，无 WebUI 流程 |
| 模型运营 models/metrics | `/models`、总览页 | 已有（补侧栏入口） | |
| 用户/登录会话/临时令牌 | `/settings#access` | 已有 + 补齐令牌创建/撤销 | 令牌只显示一次 |
| 会话/Discord 聊天日志/admin·operator·披露审计 | `/data/sessions` | 已有 | |

## API 覆盖

`/api/v1/moho/*` 共 75 条（74 条旧路由等价迁移 + 新增只读薄适配
`GET /api/v1/moho/features`）：每条都有 dashboard 调用方，由
`dashboard/tests/mohoWebui.test.mjs` 做 method+path 精确回归校验（新增 moho 路由
而没接 UI 时该测试会失败）。

`features` 只投影布尔/计数/非敏感标量（admin 名单只给计数、webhook uuid 只给是否
已配置），开关真值来自 bot 配置文件合并 `.local.yaml` 后补 schema 默认值；
无配置文件的 runtime-only bot 返回 `features: null` 并在 UI 明示，不拿默认值冒充真值。
开关写入复用已有 `PUT /api/v1/bots/{id}`（深合并、schema 校验、confirmation），
不新增写端点。

## 已知边界

- 广播、ACP 无 WebUI 操作面（见上表），不是遗漏，是后端未暴露/设计如此。
- Planner/Governor/情绪的实时内部状态（预算消耗、心情曲线）后端未暴露；
  能看的是开关、好感度页、披露审计与干跑结果。
- 语义记忆只有导入预检，没有正式导入端点。
- 技能包上传与文件编辑走 `/api/v1/skills` API，WebUI 只做启停与 Neo 流水线。
