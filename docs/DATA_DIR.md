# DATA_DIR 拆分：APP_ROOT / DATA_DIR 盘点与迁移状态

阶段 1.5 第一刀（pkg/datadir-inventory）盘点 + 第二刀（pkg/datadir2）config 迁移 + 第三刀（pkg/datadir3）运行时状态目录。本文是全仓路径盘点清单 + seed-on-first-boot 设计与迁移进度（第二、三刀均已合并）。

> **当前状态警告**：`MOHO_DATA_DIR` 现在可以把 v1 files/chat/api-keys、主 SQLite、setup 写入、seed 模板、**config loader 全部读路径（config/、.env*、config.json、provider(.local).yaml、systemPromptFile）、hot-reload 监听、providers/config-store 写路径、update/preflight 的 DB 判定与备份、characters catalog** 搬到外部卷，seed 的 config 会被 loader 真正读到。world/device/emotion/model-catalog 等运行时状态第三刀已迁（§6 剩余：种子模板化、operator 工具语义、storage.path 分叉）。因此**还不能**把 APP_ROOT 设为只读、也不能指望「只挂 /data 卷」就完整持久化；那要等 §6 全部落地。

## 1. 定义

| 名称 | 环境变量 | 默认 | 内容 | 运行时权限 |
|---|---|---|---|---|
| APP_ROOT | `MOHO_ROOT` | 进程 cwd | 代码树：`src/`、`dist/`、`plugins/`、`extensions/`、`dashboard/`、`docs/`、`package.json`、构建产物 `webui/`、种子模板源 `data/`（tracked 部分） | 只读（目标） |
| DATA_DIR | `MOHO_DATA_DIR` | `<APP_ROOT>/data` | 一切可变状态：config、`.env*`、SQLite、characters/prompts 用户文件、files/chat/api-keys、日志缓存等 | 可写、持久卷（如 Maritime `/data`） |
| WEBUI_DIR | `MOHO_WEBUI_DIR` | `<APP_ROOT>/webui` | dashboard 构建产物（`dashboard/vite.config.ts` 的 `outDir`） | 只读；**是代码不是状态，永不跟随 DATA_DIR**，否则空卷上控制台 404 |

解析优先级（`resolveDataDir`，`src/core/data-dir.ts`）：

1. 宿主/测试显式注入的 `dataDir` 选项；
2. `MOHO_DATA_DIR`（空白视为未设；相对值相对 APP_ROOT 解析，不相对 cwd，结果与启动目录无关）；
3. `<APP_ROOT>/data`（历史布局，未设 env 时行为完全不变）。

`MOHO_DATA_DIR`/`MOHO_WEBUI_DIR` 必须是**进程环境变量**（部署层注入）：解析发生在 config loader 读 `data/.env*` 之前，写进 `.env.local` 不生效（与 `MOHO_ROOT` 现状一致）。

注意与三个 v1 store 原内联 fallback 的差别：原来是 `dataDir ?? rootDir/data ?? MOHO_DATA_DIR`，而 AdminServer 永远注入 `<rootDir>/data`，导致生产路径上 `MOHO_DATA_DIR` 永远不生效。现为 env 赢过 rootDir 派生默认值，显式注入仍赢过 env。

配置相对路径重基（`rebaseDataPath`）：指向历史树内 `data/` 的相对路径（如 storage 默认 `./data/mohobot.db`、`data/backups`）重基到 DATA_DIR；绝对路径与 `:memory:` 原样；其它相对路径仍相对 APP_ROOT；`data/../` 逃逸不重基，保持历史解析，配置值不能被静默重定向到 DATA_DIR 之外。

## 2. 盘点方法与数字

基线 `integration` 24536c7，`src/ scripts/ plugins/ extensions/ app.js ecosystem.config.cjs`，排除 `*.test.ts` 与 `node_modules`：

| 指标 | 数量 |
|---|---|
| `rootDir`/`MOHO_ROOT`/`stateRoot`/`dataDir` 出现行 / 文件 | 304 行 / 54 文件 |
| 含 `data/` 或 `path.join/resolve(... 'data' ...)` 的行 / 文件（含注释与文案） | 142 行 / 39 文件 |
| 其中真正的 `path.join/resolve` data 拼接 | 48 处 |
| 文件写入调用（`writeFile`/`appendFile`/`mkdir`/`createWriteStream`/`copyFile`/`rename`）行 / 文件 | 51 行 / 17 文件 |
| `git ls-files data` tracked 种子文件 | 35 个 |
| webui 静态：生产代码 | `src/admin/server.ts` `#static` 1 处 + `dashboard/vite.config.ts` outDir 1 处（另有 6 个测试文件造 `webui/index.html`） |
| `MOHO_DATA_DIR` 原有引用 | 3 个 v1 store 的 fallback（被 rootDir 遮蔽，见 §1）+ 2 处注释 |

另有隐式路径不在上述 grep 内：config 值里的相对路径（`storage.path`、`hotReload.paths`、`plugins.dir`、`systemPromptFile`）、`process.cwd()` 直拼（`plugins/devtools/commands.ts` 的 `data/prompts`）、SQLite 内部派生（migration backup 默认 `<db 同目录>/backups`）、pm2 `ecosystem.config.cjs` 的绝对日志路径。§4/§6 逐项列出。

## 3. `data/` 内种子 vs 可变状态分类

tracked 35 个文件全部是种子/模板；可变状态全部被 `.gitignore` 排除。混杂的危险在于：已部署的 `<APP_ROOT>/data` 里种子与状态（`.env.local`、`config.json`、`*.db`、聊天日志）同目录，seed 绝不能整目录拷贝（见 §7 allowlist）。

| 类别 | 文件 | 说明 |
|---|---|---|
| 种子·运行必需 | `config/global.yaml`、`config/bots/main.yaml`、`provider.yaml`、`characters/moho.md`、`prompts/moho-system.md` | 冷启动读路径；`main.yaml` 含部署专属 Discord ID，模板化待办（§6） |
| 种子·参考示例 | `.env.example`、`config.example.json`、`config/global.local.example.yaml`、`provider.example.yaml`、`models/*.example.yaml`（4 个） | 不被运行代码直接读 |
| 种子·数据资产 | `models/free-endpoint-catalog.json`、`admin/prompt-source.json`、`admin/prompt-source-vc.json`、`prompts/*.txt` 人格库 14 个 + `moho-persona-acceptance.local.md` | catalog 被 model-catalog 读同目录的 `catalog.json`（可变）；prompt-source 与人格库的读路径在 devtools/admin |
| 种子·占位 | `external-prompts/.gitkeep`、`memory/.gitkeep`、`runtime/.gitkeep`、`world/.gitkeep` | 只保目录 |
| 可变·秘密 | `.env`、`.env.local`、`config.json`（AstrBot 投影，含 provider key 占位）、`config/*.local.yaml`、`provider.local.yaml` | 永不 seed、永不进镜像 |
| 可变·数据库 | `mohobot.db`（+wal/shm）、`api-keys.db`、`chat/chat.db`、`files/files.db`、`backups/` | 主库与三个 v1 专用库 |
| 可变·用户内容 | `characters/*.md`（catalog 写）、`prompts/` 用户增删、`files/objects/`、`external-prompts/` | 与种子同目录，用户文件优先 |
| 可变·运行状态 | `config/global.local.yaml` 等 overlay、`models/catalog.json`、`emotion/`、`persona-ab/`、`contexts/`、`world/*.json`、`bots/<id>/...`、`memory/*.json`、`storage/*.json`、`runtime/*`、`chat.migrated/`、`logs/`、`cache/`、`traces/` | 多为 JSON 状态或缓存；stats cleanup 只清 `logs|cache|traces` |
| APP_ROOT 可变残留 | `logs/`（pm2/setup）、`.secrets/`、`dist/`、`webui/`（构建产物，gitignore）、`.mohobot-update.lock/` | `logs/`、`.secrets/` 第三刀已迁（外部 DATA_DIR 时落 `<DATA_DIR>/logs|.secrets`，默认布局保持 `<APP_ROOT>/logs|.secrets` 逐字不变，见 §5）；`dist/`、`webui/` 是构建产物，属 APP_ROOT；preflight 的 `logs` 探针属第二刀 |

## 4. 全仓写入/读取点清单（按归属）

状态列：✅ 本刀已迁；⏳ 待迁（§6）；🏠 APP_ROOT 本就正确，不迁。

### 4.1 已迁（DATA_DIR）

| 位置 | 路径 | 读写 | 状态 |
|---|---|---|---|
| `src/core/data-dir.ts` | 解析 + seed + marker `.moho-seed.json` | 写 marker/种子 | ✅ 新增 |
| `src/admin/server.ts` `#v1Deps` / `dataDir` getter | `ctx.deps.dataDir` 注入全部 v1 域 | — | ✅ 显式 `v1DataDir` > env > `<root>/data` |
| `src/admin/server.ts` `#static` / `webuiDir` getter | `<APP_ROOT>/webui`（`MOHO_WEBUI_DIR` 可覆盖） | 读 | 🏠 明确不跟随 DATA_DIR |
| `src/admin/v1/domains/files-store.ts` | `<DATA_DIR>/files/{objects,tmp,files.db}` | 写 | ✅ |
| `src/admin/v1/domains/chat-store.ts` | `<DATA_DIR>/chat/chat.db` | 写 | ✅ |
| `src/admin/v1/domains/apikeys-store.ts` | `<DATA_DIR>/api-keys.db` | 写 | ✅ |
| `files.ts`/`account.ts`/`chat-store.ts` store cache | cache key 改为解析后 DATA_DIR | — | ✅ 同卷多 rootDir 共享一连接 |
| `src/admin/v1/domains/stats.ts` `dataDirOf` | storage 统计/cleanup 的 data 目录 | 读/删 | ✅ 无 server 注入时也认 env |
| `src/storage/index.ts` sqlite factory | `storage.path`、`options.backupDir` 经 `rebaseDataPath` | 写 | ✅ `CreateStorageOptions.dataDir` / `StorageFactoryDeps.dataDir` |
| `src/storage/chatlog.ts` `defaultChatLogPath` | fallback 句柄开 `<DATA_DIR>/mohobot.db`，与主库一致 | 写 | ✅（`MOHO_STORAGE_PATH` 自定义路径时 fallback 仍对不齐，属既有问题；attached 句柄优先） |
| `src/setup.ts` `runSetup` | 目录、`.env.local`、`mohobot.db`、legacy 迁移目标、`*.local.yaml` overlay、seed | 写 | ✅ `SetupOptions.dataDir`/`SetupResult.dataDir`；`logs/`、`.secrets/` 仍 APP_ROOT |
| `src/index.ts` `Runtime.boot` | 启动 seed、storage 与 AdminServer 注入 DATA_DIR、日志打印 root+dataDir | 写 seed | ✅ |
| `src/config/loader.ts` | `<DATA_DIR>/config/`（global/bots + local overlay）、`<DATA_DIR>/.env*`、`<DATA_DIR>/config.json`、`<DATA_DIR>/provider(.local).yaml`、bot `systemPromptFile` 的 `data/...` 重基 | 读 | ✅ 第二刀；`ConfigLoaderOptions.dataDir` + `loader.dataDir`。root `.env*` 仍作 base layer 被 DATA_DIR 同名文件覆盖；legacy `<root>/config` 仅默认 in-tree 布局兜底，外部 DATA_DIR 时不读代码树 config，seed 副本为准 |
| `src/core/hot-reload.ts` + schema `hotReload.paths` | `data/...` 监听路径经 `rebaseDataPath` 落 DATA_DIR，`plugins` 等仍 APP_ROOT；classify 双根判断（DATA_DIR 的 `config/`、`config.json`、`provider*.yaml`、`characters/` + legacy root 前缀） | 监听 | ✅ 第二刀；`data/characters/*.md` 现在也分类为 character（此前 unknown） |
| `src/admin/v1/domains/providers.ts` | `<DATA_DIR>/config.json` 读写 | 写 | ✅ 第二刀；deps `dataDir`（domain/opts/deps 三处形状都认，含 `v1DataDir`），server 显式注入 |
| `src/admin/v1/domains/config-store.ts` | `<DATA_DIR>/config/global(.local).yaml` 读写 | 写 | ✅ 第二刀；`ConfigStoreOptions.dataDir`，rootDir/dataDir 任一给出即启用落盘，都不给仍 sqlite-overlay-only；store cache 改按解析后 DATA_DIR 分键 |
| `src/characters/catalog.ts` | `<DATA_DIR>/characters/*.md` | 读写删 | ✅ 第二刀；构造 `(rootDir, {dataDir})`，server 与 cross-chat 显式注入，seed 的 `moho.md` 从卷上读 |
| `scripts/preflight.ts` | seed 外部 DATA_DIR、探活 DATA_DIR/backups/runtime + APP_ROOT `logs/`、loader 读 DATA_DIR、storage 路径 rebase | 写探针 | ✅ 第二刀；结果新增 `dataDir`，`writableDirectories` 改绝对路径 |
| `scripts/update.ts` | DB 判定：process env → `<DATA_DIR>/.env.local` → root `.env.local`；`<DATA_DIR>/config/global.yaml`+`global.local.yaml` 合并 storage；`data/...` 路径 rebase；备份写 `<DATA_DIR>/backups/` | 写 | ✅ 第二刀；`UpdateOptions.dataDir` / `--data-dir`，结果新增 `dataDir`；更新锁仍 APP_ROOT |
| `src/admin/setup-control.ts` | setup 写 `<DATA_DIR>/.env.local` | 写 | ✅ 第二刀显式透传 `dataDir`（此前靠 env）；文案改 `<DATA_DIR>` |
| `src/emotion/manager.ts` | `<DATA_DIR>/emotion/<botId>/*.json` | 写 | ✅ 第三刀；`EmotionManagerOptions.dataDir` |
| `src/pipeline/persona-ab.ts` | `<DATA_DIR>/persona-ab/<botId>/<userId>.json` | 写 | ✅ 第三刀；repository/service `dataDir`，bot runtime 的 prompt 文件 `data/...` 经 `rebaseDataPath` 重基 |
| `src/pipeline/public-relationships.ts` | `<DATA_DIR>/bots/<id>/relationships/public.json` / `<DATA_DIR>/relationships/public.json` | 读 | ✅ 第三刀；`load(rootDir, botId, {dataDir})` |
| `src/context-archiver/index.ts` | `<DATA_DIR>/contexts/<botId>/*.jsonl`、archived | 写 | ✅ 第三刀；`ContextArchiverOptions.dataDir` |
| `src/ai/model-catalog.ts`（+`catalog-refresh.ts`、admin server） | `<DATA_DIR>/models/catalog.json` | 写 | ✅ 第三刀（不属第二刀 config 范围）；`plugins/model-catalog` 的缓存本就走插件 Storage，随主库迁移 |
| `src/admin/world.ts`、`device.ts`、`affinity.ts`、`world-storage.ts` | 主库（共享 Storage 或 `<DATA_DIR>/mohobot.db`）、legacy JSON `<DATA_DIR>/world|bots/<id>/world|memory/*.json`（只读迁移输入） | 写 | ✅ 第三刀；有 CAS 的共享 Storage 直接复用（不再开第二连接、与 `storage.path` 必然一致，`close()` 不关共享连接），无共享时开 `<DATA_DIR>/mohobot.db` |
| `src/pipeline/pipeline.ts` `stateRoot`/`dataDir` | World/Device 状态 | 写 | ✅ 第三刀；bot runtime 注入 rootDir+dataDir+storage，`stateRoot` 语义收窄为 APP_ROOT |
| `src/bot/runtime.ts`、`src/index.ts` world.tick | emotion/persona-ab/archiver/relationships/world 注入 dataDir（+storage） | 写 | ✅ 第三刀；`BotRuntimeDeps.dataDir` |
| `src/admin/server.ts` / `api-router.ts` 其余构造 | world/device/affinity/catalog/setup-control 注入解析后 DATA_DIR（+共享 storage） | 写 | ✅ 第三刀（characters 构造仍 rootDir，属第二刀） |
| `src/admin/setup-control.ts` | setup 写 `<DATA_DIR>/.env.local`（经 `runSetup`） | 写 | ✅ 第三刀；显式 dataDir 透传 + 文案更新 |
| `src/discord/client.ts` presence | WorldStore（rootDir/dataDir 经 gateway deps 透传） | 读 | ✅ 第三刀；`GatewayFactoryDeps.dataDir`/`DiscordGatewayOptions.dataDir` |
| `plugins/human-simulator/index.ts` | World/Affinity（`resolveAppRoot()` + store 内解析 DATA_DIR） | 写 | ✅ 第三刀；插件 ctx storage 是 per-plugin 命名空间，不能替代共享库，仍是独立连接但落 DATA_DIR |
| `src/setup.ts` logs/.secrets | 默认 `<APP_ROOT>/logs|.secrets`；外部 DATA_DIR 时 `<DATA_DIR>/logs|.secrets` | 写 | ✅ 第三刀；`resolveLogsDir/resolveSecretsDir`，`.secrets` 创建 mode 0700（内文件 0600 约定不变） |
| `ecosystem.config.cjs` | pm2 日志 + `MOHO_DATA_DIR` 透传 | 写 | ✅ 第三刀；进程 env 设 `MOHO_DATA_DIR` 时日志落 `<DATA_DIR>/logs/`，未设逐字不变 |
| `plugins/devtools/commands.ts` `!换人` | `<DATA_DIR>/prompts` ∪ `<APP_ROOT>/data/prompts`（只读列表） | 读 | ✅ 第三刀；去掉 cwd 直拼，人格库种子未扩 manifest 前靠并集兜底 |
| `extensions/demo-extension.ts` | jsonl storage `cfg.path` 经 `rebaseDataPath` | 写 | ✅ 第三刀；用上了 deps.dataDir |
| `scripts/sync-songs.ts`、`scripts/database-monitor.js` | `<DATA_DIR>/mohobot.db` | 写 | ✅ 第三刀；后者 plain JS 内镜像解析逻辑，子进程也用解析后路径 |
| `scripts/mohotest-real.ts` | pipeline/world/device/affinity 显式 `dataDir=<root>/data` | 写 | ✅ 第三刀；隔离不被外部 env 带偏 |
| `src/admin/v1/domains/misc.ts`、`plugin-install.ts` `dataDirOf` | backups/plugins-installed 的 data 目录 | 写 | ✅ 第三刀；改走 `resolveDataDir`（原 fallback 不认 env 或相对 env 按 cwd 解析） |

### 4.2 待迁（仍拼 `<rootDir>/data` 或 cwd）

第三刀后剩余的真实 `path.join(rootDir, 'data', ...)` 只剩第二刀范围 + operator 安全边界：

| 位置 | 路径 | 读写 | 备注 |
|---|---|---|---|
| `src/admin/world.ts`、`device.ts`、`world-storage.ts`、`affinity.ts` | `data/mohobot.db`（第二连接）、`data/world/*.json`、`data/bots/<id>/world/*.json`、`data/memory/affinity.json`（legacy 读） | 写 | 主库路径应与 storage 解析结果一致，避免 DATA_DIR 下开错库；`src/index.ts` world.tick、`src/bot/runtime.ts`、`src/discord/client.ts`、`src/pipeline/pipeline.ts`（`stateRoot`）、`plugins/human-simulator` 都是调用方 |
| `src/ai/model-catalog.ts`（+`catalog-refresh.ts`、admin server） | `data/models/catalog.json` | 写 | |
| `src/emotion/manager.ts` | `data/emotion/<botId>/*.json` | 写 | bot runtime 注入 rootDir |
| `src/pipeline/persona-ab.ts` | `data/persona-ab/` | 写 | |
| `src/pipeline/public-relationships.ts` | `data/bots/<id>/relationships/public.json` / `data/relationships/public.json` | 读 | |
| `src/context-archiver/index.ts` | `data/contexts/<botId>/*.jsonl`、archived | 写 | |
| `src/admin/v1/domains/auth.ts` | setup 相关文案/状态判断仍提旧路径 | 写 | setup 本体已迁（setup-control 第二刀显式透传）；剩 auth 域文案 |
| `src/admin/server.ts` 其余 | `docs/openapi.yaml`（🏠 APP_ROOT 读）、world/affinity/device/catalog 构造传 rootDir | 读/写 | characters 已迁；随各 store 迁移改注入 |
| `src/bot/runtime.ts` | `plugins.dir`（🏠）、`dist/plugins`（🏠）、prompt 文件相对 root 读、emotion/persona-ab/relationships 注入 | 读 | prompt 路径应支持 DATA_DIR 相对 |
| `src/operator/tools.ts`、`src/acp/*`、`plugins/operator` | git/npm/patch 目标 rootDir（🏠 代码面）；config 工具限定 `data/config/` 前缀 | 写 | patch 面是 APP_ROOT 正确；config 工具前缀要改 DATA_DIR 语义，operator 安全边界单独评审 |
| `scripts/sync-songs.ts`、`scripts/database-monitor.js` | 直拼 `data/mohobot.db`（后者 cwd） | 写 | 改 resolveDataDir |
| `plugins/devtools/commands.ts` | `path.join(process.cwd(),'data','prompts')` | 读 | cwd 依赖，改注入 |
| `extensions/demo-extension.ts` | jsonl storage `path.resolve(deps.rootDir, cfg.path)` | 写 | deps 已带 dataDir，示例扩展未用 |
| `src/setup.ts` ROOT_DIRECTORIES | `logs/`、`.secrets/` | 写 | 迁 DATA_DIR 需连带 pm2 ecosystem 日志路径与 preflight |
| `ecosystem.config.cjs` | `MOHO_ROOT` 与日志绝对路径写死 | — | 部署文件，加 `MOHO_DATA_DIR` 示例待部署包 |
| `src/config/loader.ts` | `data/config/`、`data/.env*`、`data/config.json`、`data/provider(.local).yaml`、legacy `config/`、bot `systemPromptFile` 相对 root | 读 | **第二刀（并行中）最大一块**；迁后 seed 的 config 才真正被读 |
| `src/core/hot-reload.ts` + schema 默认 `hotReload.paths` | `data/config`、`data/config.json`、`data/provider*.yaml`、`plugins` | 监听 | 第二刀，与 loader 同批 |
| `src/characters/catalog.ts` | `data/characters/*.md` | 读写删 | 第二刀；admin server 构造仍传 rootDir |
| `src/admin/v1/domains/providers.ts` | `data/config.json` 读写（`deps.rootDir`） | 写 | 第二刀；与 loader 投影同文件，必须同批 |
| `src/admin/v1/domains/config-store.ts` | `data/config/global(.local).yaml` 读写 | 写 | 第二刀，同上 |
| `scripts/preflight.ts` | WRITABLE=`data,data/backups,data/runtime,logs`；storage 路径相对 root | 写探针 | 第二刀；改 DATA_DIR + rebase（logs 探针应改 `resolveLogsDir`） |
| `scripts/update.ts` | 读 `data/.env.local`、`data/config/global.yaml` 定 DB 路径；备份写 `data/backups/`；锁 `.mohobot-update.lock/`（🏠） | 写 | 第二刀；与 loader/storage 同批，否则更新备份错库 |
| `src/operator/tools.ts`、`src/acp/*`、`plugins/operator` | git/npm/patch 目标 rootDir（🏠 代码面）；config 工具限定 `data/config/` 前缀 | 写 | patch 面是 APP_ROOT 正确；config 工具前缀要改 DATA_DIR 语义，operator 安全边界单独评审，未排期 |
| 独立构造的 World/Device/Affinity（discord presence、human-simulator、脚本） | `<DATA_DIR>/mohobot.db` | 写 | 已落 DATA_DIR，但若 `storage.path` 被配置到 `data/mohobot.db` 之外，独立连接与主库仍分叉（既有问题）；admin/pipeline/bot/index 路径已共享 Storage 不受影响。彻底解法是给 gateway/plugin ctx 透传共享 Storage，属后续接线 |
| 种子模板化 | `config/bots/main.yaml` 部署专属 ID、人格 prompt 库 14 个 + `admin/prompt-source*.json` 未 seed | 读 | §6；devtools 列表已用并集兜底，bot systemPromptFile 读路径在第二刀 |

### 4.3 APP_ROOT 本就正确（不迁）

`src/index.ts` extensions 加载（`extensions/`、`dist/extensions`）、`src/bot/runtime.ts` plugins 目录、`scripts/build.mjs`（`dist/`、plugin manifest 拷贝）、`dashboard/vite.config.ts` outDir→`webui/`、`src/admin/server.ts` openapi 与 webui 静态、`src/admin/v1/domains/stats.ts` 读 `package.json`/`dashboard/package.json` 版本、operator 的 git/npm/patch 代码面、`scripts/scan-secrets.ts`（git 工作树）、`app.js`（`dist/` 入口）。经 SQLite `Storage` 接口落盘的域（memory/knowledge/tasks/outbox/auth/audit 等）无独立路径，随主库迁移自动跟随。

## 5. 行为变化（第一刀 + 第二刀）

第一刀：

1. 设 `MOHO_DATA_DIR=/data` 后：v1 files/chat/api-keys、主 SQLite（默认 `./data/mohobot.db` 与 `data/...` 形态的 backupDir）、setup 全部写入、stats 统计/cleanup 落到 `/data`；启动与 setup 会 seed 模板并写 `/data/.moho-seed.json`。
2. 第二刀起，config 也落卷：loader 读 `/data/config/`、`/data/.env*`（root `.env*` 仍作 base、卷上同名覆盖）、`/data/config.json`、`/data/provider(.local).yaml`，`systemPromptFile: data/...` 重基到卷上；hot-reload 监听卷上 config 文件；providers 写 `/data/config.json`、config-store 写 `/data/config/global.local.yaml`、characters 读写 `/data/characters/`；update 的 DB 判定/备份与 preflight 的探活/开库都对齐卷上路径。seed 的 config 因此真正被读，空卷冷启动的 config 面完整（world/emotion 等状态面仍未迁，见 §6）。
3. 外部 DATA_DIR 时 legacy `<root>/config` 不再兜底（默认布局仍兜底）：代码树里的模板/旧 config 不会影子覆盖卷上用户 config；迁移已有部署时需把旧 `data/` 内容拷到卷上，seed 只补模板、不搬用户文件。
4. 不设 env：所有路径与历史一致（hot-reload 对 `data/characters/*.md` 的分类由 unknown 变 character 是唯一例外，属修正）；seed 为 no-op 且不写 marker，git 工作树无新文件。
5. 显式注入（`v1DataDir`、各 `dataDir` 选项）仍优先于 env；`vitest.setup.ts` 除 throwaway `MOHO_ROOT` 外也清掉继承的 `MOHO_DATA_DIR`，防部署 env 漏进测试读写真卷。
6. 新增 `MOHO_WEBUI_DIR` / `AdminServerOptions.webuiDir`，默认 `<APP_ROOT>/webui` 不变。
7. store cache key 改为解析后 DATA_DIR：同卷不同 rootDir 不再开两个 SQLite 连接；config-store cache 同理按 DATA_DIR 分键。

第三刀（`pkg/datadir3`）：

6. 设 `MOHO_DATA_DIR=/data` 后再加上：emotion、persona-ab、context-archiver、public-relationships（读）、model-catalog 缓存、world/device/affinity（DB + legacy JSON 读）、pipeline World/Device、discord presence、human-simulator、sync-songs/database-monitor 全部落 `/data` 之下；APP_ROOT 无新文件（测试以空 root 目录断言）。
7. world/device/affinity 在 admin/pipeline/bot-runtime/index 路径改用共享主 Storage（需 CAS；无 CAS 的自定义 driver 回退独立 `<DATA_DIR>/mohobot.db` 连接，行为同旧版），`close()` 不再关闭共享连接。独立构造（discord/human-simulator/脚本）仍开独立连接，但路径已是 `<DATA_DIR>/mohobot.db`。
8. `logs/`、`.secrets/`：默认布局保持 `<APP_ROOT>/logs`、`<APP_ROOT>/.secrets` 逐字不变（它们历史上不在 `data/` 下）；外部 DATA_DIR 时 setup 建 `<DATA_DIR>/logs`、`<DATA_DIR>/.secrets`，pm2 ecosystem 在进程 env 有 `MOHO_DATA_DIR` 时把日志写到 `<DATA_DIR>/logs/` 并透传该 env。`.secrets` 新建 mode 0700（此前默认 umask 权限，只收紧不放宽；已存在目录不 chmod）。
9. cwd 直拼消除：devtools `!换人` 改读 `<DATA_DIR>/prompts` ∪ `<APP_ROOT>/data/prompts`；database-monitor 改 `MOHO_ROOT`/`MOHO_DATA_DIR` 解析；pipeline/discord/human-simulator 的 root 解析统一走 `resolveAppRoot`。
10. 不设 env 时上述全部路径与历史逐字一致（`data-dir-runtime.test.ts` 默认布局组断言）；所有 store 新增可选 `dataDir` 显式注入，赢过 env。
11. 未新增任何 JSON 持久化：已有 JSON 状态文件只改路径解析，格式不变。

**现在能否「APP_ROOT 只读 + 只挂 /data」运行？不能。** 还差：第二刀（config loader/hot-reload/providers/config-store/update/preflight/characters catalog）落地——在此之前外部 DATA_DIR 里的 seed config 不会被读、characters 仍写 APP_ROOT、preflight/update 仍探针/备份旧路径；其后还要种子模板化（§6.2）与只读冒烟（§6.3）。第三刀范围内已无未迁写入点。

## 6. 待迁顺序建议

1. ~~config loader + hot-reload + providers/config-store + update/preflight~~ ✅ 第二刀（`pkg/datadir2`，含 characters catalog）。
2. model-catalog + emotion + persona-ab + context-archiver + public-relationships（构造参数 rootDir→dataDir 的机械替换，调用方在 bot runtime/admin server）。
3. world/device/affinity/world-storage 的主库第二连接改走 storage 解析路径（避免与主库分叉），连带 pipeline `stateRoot`、discord client、human-simulator。
4. `logs/`、`.secrets/`、devtools prompts cwd、demo-extension、sync-songs/database-monitor、ecosystem 示例；operator config 工具的 `data/config/` 前缀语义（安全边界单独评审）。
5. 种子模板化：`config/bots/main.yaml` 去部署专属 ID；人格 prompt 库 14 个文件与 `admin/prompt-source*.json` 是否 seed 需产品确认后再加进 manifest。
6. 全部落地后：APP_ROOT 只读冒烟 + 空 `/data` 冷启动 + 旧 `/data` 升级启动集成测试（阶段 1.5 验收），Dockerfile 设 `MOHO_DATA_DIR=/data`。
2. 种子模板化：`config/bots/main.yaml` 去部署专属 ID；人格 prompt 库 14 个文件与 `admin/prompt-source*.json` 是否 seed 需产品确认后再加进 manifest 并递增 `SEED_VERSION`。
3. operator config 工具前缀改 DATA_DIR 语义（安全边界单独评审）；独立构造 World/Device 的共享 Storage 透传（gateway/plugin ctx），消除自定义 `storage.path` 分叉。
4. 全部落地后：APP_ROOT 只读冒烟 + 空 `/data` 冷启动 + 旧 `/data` 升级启动集成测试（阶段 1.5 验收），Dockerfile 设 `MOHO_DATA_DIR=/data`。

## 7. Seed-on-first-boot 设计

实现：`seedDataDir()`（`src/core/data-dir.ts`），由 `Runtime.boot` 与 `runSetup` 调用（setup 在 legacy 迁移之后调用，迁移的用户文件赢过种子）。

- **Allowlist manifest** `SEED_FILES`（10 个）：`config/global.yaml`、`config/bots/main.yaml`、`config/global.local.example.yaml`、`provider.yaml`、`provider.example.yaml`、`config.example.json`、`.env.example`、`characters/moho.md`、`prompts/moho-system.md`、`models/free-endpoint-catalog.json`。绝不整目录拷贝——源 `data/` 在部署机上含 `.env.local`/`config.json`/`*.db`。
- **Fill-missing only**：每次启动补缺失文件，`COPYFILE_EXCL` 保证已存在文件永不覆盖（并发写也安全）；用户改动跨重启/升级保留。
- **版本标记** `<DATA_DIR>/.moho-seed.json`：`{seedVersion, seededAt, files[]}`。`SEED_VERSION` 在 manifest 或模板有运营可见变化时递增；标记只记录「这卷最后按哪版 seed 过」，**不触发覆盖**。
- **升级合并规则**：新版新增模板→下次启动自动补齐；新版修改已有模板→不自动合并，用户文件保持原样，运营按 marker 版本对照 APP_ROOT 模板手动合并（config 类文件本就有 `*.local.yaml` overlay 机制，模板变更主要影响新装）。这是刻意选择：自动三方合并 YAML/JSON 的风险大于收益。
- **源缺失容忍**：manifest 源文件不存在时记入 `missing` 跳过，不阻断启动；seed 整体失败在 boot 只 warn（卷真不可写时 storage init 仍 fail-closed）。
- **树内 no-op**：DATA_DIR 为默认 `<APP_ROOT>/data` 时不拷贝、不写 marker，历史布局与 git 状态零变化。
- 未 seed：`.gitkeep` 占位、人格 prompt 库（默认 system prompt 除外）、`models/*.example.yaml`、`admin/prompt-source*.json`——见 §6.5，确认后再扩 manifest 并递增 `SEED_VERSION`。

## 8. 验证

`src/core/data-dir.test.ts`（22 测试）：

- 默认路径回归：无 env 时 resolve/store/storage/AdminServer 全部为历史路径；
- `MOHO_DATA_DIR` 指向临时目录：files/chat/api-keys/主 SQLite 落点正确且 `<root>/data` 未被创建；显式注入赢 env；
- 空 DATA_DIR 冷启动冒烟：seed+setup+store+AdminServer，webui 仍从 APP_ROOT served（200），APP_ROOT 的 `data/` 无 env/db 写入；
- seed 不覆盖用户文件、allowlist 不带秘密/DB、树内 no-op、源缺失跳过；
- rebase 边界：绝对路径/`:memory:`/其它相对/`data/../` 逃逸。

第二刀新增 `src/core/data-dir-config.test.ts`（13 测试）+ hot-reload watch 路径断言：

- 默认回归：无 env 时 loader/catalog/hot-reload 路径与历史一致；
- 显式 `dataDir` 与 `MOHO_DATA_DIR` 落点：config/bots/env/provider/config.json/systemPromptFile 只读卷上副本（代码树 in-tree + legacy decoy 被忽略），providers/config-store/characters 只写卷上、`<root>/data` 不被创建，config-store 写后 loader 读回；
- seed 后 config 被读：空卷 seed → loader 读到 seeded global/bot，catalog 列出 seeded `moho`；
- preflight 空卷 seed+探活+rebased DB 落点；update 备份源/目标都在 DATA_DIR，`<DATA_DIR>/.env.local` 的 `MOHO_STORAGE_PATH` 优先于 root 副本。

完整进程级空卷冷启动（Discord 网关等）要等 §6 剩余状态面迁完才能验，本刀不宣称。
完整进程级空卷冷启动（Discord 网关等）要等 §6.1 config loader 迁移后才能验，本刀不宣称。

第三刀验证 `src/core/data-dir-runtime.test.ts`（10 测试）+ `plugins/devtools/devtools.test.ts` 新增 1 测试：

- `resolveLogsDir/resolveSecretsDir`：默认/显式 in-tree 保持 APP_ROOT 路径，外部 DATA_DIR 落卷内，显式赢 env；
- `MOHO_DATA_DIR` 指向临时目录：emotion/persona-ab/archiver/catalog/public-relationships/world/device/affinity/world-storage 写入全部落 DATA_DIR 且 APP_ROOT 目录为空；legacy world JSON 从 DATA_DIR 导入；
- 显式 `dataDir` 赢 env；共享 Storage 时 world/device 不建第二 DB 文件且 `close()` 不关主连接；pipeline `stateRoot+dataDir+storage` 读到卷内 world 状态且 APP_ROOT 无文件；
- 默认布局：各 store 路径逐字为 `<root>/data/...`，setup 建 `<root>/logs` + `<root>/.secrets`（0700）且 `directoriesCreated` 标签不变；外部 DATA_DIR 时 setup 只在卷内建 logs/.secrets（0700），APP_ROOT 为空；
- devtools `!换人` 并集列出 DATA_DIR 与 APP_ROOT 两处 prompts。
