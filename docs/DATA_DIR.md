# DATA_DIR 拆分：APP_ROOT / DATA_DIR 盘点与迁移状态

阶段 1.5 第一刀（pkg/datadir-inventory）盘点 + 第二刀（pkg/datadir2）config 迁移 + 第三刀（pkg/datadir3）运行时状态目录 + 种子模板化包（pkg/seed-templates：`MOHO_SEED_DIR`、main.yaml 模板化、人格库 seed 决策）。本文是全仓路径盘点清单 + seed-on-first-boot 设计与迁移进度。

> **当前状态警告**：`MOHO_DATA_DIR` 现在可以把 v1 files/chat/api-keys、主 SQLite、setup 写入、seed 模板、**config loader 全部读路径（config/、.env*、config.json、provider(.local).yaml、systemPromptFile）、hot-reload 监听、providers/config-store 写路径、update/preflight 的 DB 判定与备份、characters catalog** 搬到外部卷，seed 的 config 会被 loader 真正读到。world/device/emotion/model-catalog 等运行时状态第三刀已迁；种子模板化已落地（`MOHO_SEED_DIR` 单份种子、`main.yaml` 去部署 ID、人格库进 allowlist，§7）。operator config 工具已改 DATA_DIR 语义（§6.6）、APP_ROOT 只读进程级冒烟已过（§6.7/§8）、`provider.yaml` 已去部署网关（§7）。§6 剩余：storage.path 分叉（独立构造 World/Device 的共享 Storage 透传）、docker `--read-only` 真挂载实测。因此进程级可宣称「APP_ROOT 只读 + DATA_DIR 可写」跑通，容器级仍待实测。

## 1. 定义

| 名称 | 环境变量 | 默认 | 内容 | 运行时权限 |
|---|---|---|---|---|
| APP_ROOT | `MOHO_ROOT` | 进程 cwd | 代码树：`src/`、`dist/`、`plugins/`、`extensions/`、`dashboard/`、`docs/`、`package.json`、构建产物 `webui/`、种子模板源 `data/`（tracked 部分） | 只读（目标） |
| DATA_DIR | `MOHO_DATA_DIR` | `<APP_ROOT>/data` | 一切可变状态：config、`.env*`、SQLite、characters/prompts 用户文件、files/chat/api-keys、日志缓存等 | 可写、持久卷（如 Maritime `/data`） |
| WEBUI_DIR | `MOHO_WEBUI_DIR` | `<APP_ROOT>/webui` | dashboard 构建产物（`dashboard/vite.config.ts` 的 `outDir`） | 只读；**是代码不是状态，永不跟随 DATA_DIR**，否则空卷上控制台 404 |
| SEED_DIR | `MOHO_SEED_DIR` | `<APP_ROOT>/data` | seed 模板源（tracked 模板树）：`seedDataDir` allowlist 的拷贝来源。Docker 镜像只带一份 `/app/data-seed` 并设 `MOHO_SEED_DIR=/app/data-seed`，不再双份种子 | 只读 |

解析优先级（`resolveDataDir`，`src/core/data-dir.ts`）：

1. 宿主/测试显式注入的 `dataDir` 选项；
2. `MOHO_DATA_DIR`（空白视为未设；相对值相对 APP_ROOT 解析，不相对 cwd，结果与启动目录无关）；
3. `<APP_ROOT>/data`（历史布局，未设 env 时行为完全不变）。

`MOHO_DATA_DIR`/`MOHO_WEBUI_DIR`/`MOHO_SEED_DIR` 必须是**进程环境变量**（部署层注入）：解析发生在 config loader 读 `data/.env*` 之前，写进 `.env.local` 不生效（与 `MOHO_ROOT` 现状一致）。`MOHO_SEED_DIR` 解析优先级与 DATA_DIR 同形：显式 `seedDir` 选项 > env（空白视为未设、相对值相对 APP_ROOT）> `<APP_ROOT>/data`；未设时行为与历史完全一致（`resolveSeedDir`，`src/core/data-dir.ts`）。entrypoint 同步解析并导出 `MOHO_SEED_DIR`（显式 env > 镜像 `data-seed/` > 旧布局 `<APP_ROOT>/data`），保证入口脚本首跑 allowlist seed 与应用 fill-missing seed 同源同名单。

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
| 种子·运行必需 | `config/global.yaml`、`config/bots/main.yaml`、`provider.yaml`、`characters/moho.md`、`prompts/moho-system.md` | 冷启动读路径；`main.yaml` 已模板化（无部署 Discord ID、admin 默认关、占位只在注释，真实 ID 进 `main.local.yaml` overlay，§7）；`provider.yaml` 已模板化（无部署网关 baseUrl，占位只在注释，§7） |
| 种子·参考示例 | `.env.example`、`config.example.json`、`config/global.local.example.yaml`、`provider.example.yaml`、`models/*.example.yaml`（4 个） | 不被运行代码直接读 |
| 种子·数据资产 | `models/free-endpoint-catalog.json`、`admin/prompt-source.json`、`admin/prompt-source-vc.json`、`prompts/*.txt` 人格库 14 个 | 人格库为通用角色模板（无部署 ID/密钥），已进 seed allowlist 并连同来源记录一起 seed（§7 决策）；`moho-persona-acceptance.local.md` 是 operator 本地验收笔记（`.local`），**不 seed** |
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
| `ecosystem.config.cjs` | `MOHO_ROOT` 与日志路径 | — | ✅ 部署包：路径由配置文件目录（`__dirname`）推导，`MOHO_ROOT`/`MOHO_DATA_DIR` 进程 env 可覆盖，日志落点镜像 `resolveLogsDir` |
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

**现在能否「APP_ROOT 只读 + 只挂 /data」运行？进程级已实测可以**（`app-root-readonly.test.ts`：临时 APP_ROOT 递归 chmod 只读 + 空 DATA_DIR，seed→loader→storage→AdminServer setup/files/chat/trace/backups/logs 全过且 APP_ROOT 树快照不变，§8）；**容器级 `--read-only` 真挂载 + docker build 仍未测**（机器余量不足），旧 `/data` 升级启动集成测试亦待做。

## 6. 待迁顺序建议

1. ~~config loader + hot-reload + providers/config-store + update/preflight~~ ✅ 第二刀（`pkg/datadir2`，含 characters catalog）。
2. ~~model-catalog + emotion + persona-ab + context-archiver + public-relationships~~ ✅ 第三刀。
3. ~~world/device/affinity/world-storage 主库第二连接~~ ✅ 第三刀（共享 Storage；独立构造的 storage.path 分叉见第 6 项）。
4. ~~`logs/`、`.secrets/`、devtools prompts cwd、sync-songs/database-monitor、ecosystem 示例~~ ✅ 第三刀；operator config 工具的 `data/config/` 前缀语义仍待单独评审（第 6 项）。
5. ~~种子模板化~~ ✅ pkg/seed-templates：`MOHO_SEED_DIR`（Docker 单份种子）、`main.yaml` 去部署 ID、人格库 14 个 + `admin/prompt-source*.json` 进 manifest（`SEED_VERSION` 1→2），见 §7。
6. ~~operator config 工具前缀改 DATA_DIR 语义~~ ✅ pkg/approot-ro：`src/operator/tools.ts` 的 config 工具路径语义仍为 `data/config/...`，但 `data/` 段重基到 `resolveDataDir`（显式 `ctx.dataDir` > `MOHO_DATA_DIR` > `<APP_ROOT>/data`，与 loader 同优先级；插件 `dataDir` 配置与 ACP context 可显式注入），外部 DATA_DIR 时读写卷上 `config/`、不再写代码树影子目录，默认布局逐字不变。写面扩大到持久卷的安全边界复核结论：白名单不放松（仅 `data/config/**` 的 yaml/yml/json、禁绝对路径/`..`/`.`/`~`/空段、解析后必须在 `<DATA_DIR>/config/` 内），并收紧两处——`.env*`/DB basename 显式拒绝（此前是空转的死代码、靠扩展名白名单兜底），`<DATA_DIR>/config/` 及以下任一已存在符号链接段拒绝（防植入链接把写入引出卷 config 根；DATA_DIR 本身是挂载软链不受影响）；确认（confirm staging）与审计流程不变。独立构造 World/Device 的共享 Storage 透传（gateway/plugin ctx）仍属后续，消除自定义 `storage.path` 分叉。
7. APP_ROOT 只读冒烟：进程级 ✅ pkg/approot-ro（`src/core/app-root-readonly.test.ts`，见 §8）；容器级（docker build + `--read-only` + 只挂 `/data`）与旧 `/data` 升级启动集成测试仍待有余量的机器，**未测**。

## 7. Seed-on-first-boot 设计

实现：`seedDataDir()`（`src/core/data-dir.ts`），由 `Runtime.boot` 与 `runSetup` 调用（setup 在 legacy 迁移之后调用，迁移的用户文件赢过种子）。

- **Allowlist manifest** `SEED_FILES`（26 个，seed v2）：原 10 个（`config/global.yaml`、`config/bots/main.yaml`、`config/global.local.example.yaml`、`provider.yaml`、`provider.example.yaml`、`config.example.json`、`.env.example`、`characters/moho.md`、`prompts/moho-system.md`、`models/free-endpoint-catalog.json`）+ 人格 prompt 库 14 个 `prompts/*.txt` + 来源记录 `admin/prompt-source.json`、`admin/prompt-source-vc.json`。绝不整目录拷贝——源 `data/` 在部署机上含 `.env.local`/`config.json`/`*.db`。allowlist 全部文件经测试断言无 Discord snowflake 形态的个人 ID。
- **人格库决策**：14 个 `prompts/*.txt` 是导入的通用虚拟歌手角色模板（含 `天依测试.txt`、`V6 图片识别提示词.txt`，与 `prompt-source-vc.json` 的 fileCount=14 对齐），无部署 ID/密钥，属通用模板而非个人数据，进 allowlist；`admin/prompt-source*.json` 是来源/许可记录（公开仓库 URL + commit），随人格一起 seed 使署名不脱离文件。注意来源仓库未声明许可（记录原文：keep imported prompt local unless permission is confirmed）——seed 只是把已 tracked 进本仓库/已烘进镜像的文件复制到 operator 自己的卷上，不构成再授权；对外分发镜像/仓库前仍需确认许可。`prompts/moho-persona-acceptance.local.md` 是 operator 本地验收笔记，不 seed；devtools `!换人` 的 DATA_DIR ∪ APP_ROOT 并集列表保留为兜底（用户自备人格 + 树内库），seed 后卷上即有全套。
- **main.yaml 模板化**：tracked `config/bots/main.yaml` 不再含部署专属 Discord ID（原 admin userId/guildId、peerBot、logChannelId 已移除）。占位符只写在注释里，解析结果为 `admin.enabled=false`、`userIds=[]`、`guildIds=[]`、`peerBots=[]`、`logChannelId` 缺省、token 为空——loader 不会拿占位当真实 ID 连接/授权；admin 默认关是因为空 `guildIds` 时角色名授权会在 bot 加入的**每个** guild 生效，比任一单部署意图都宽。真实 ID 写 `config/bots/main.local.yaml`（gitignored overlay，递归合并、数组整体替换），模板注释内有示例。已有部署升级：卷上已有 `main.yaml` 不被 seed 覆盖；树内布局 `git pull` 后需把原 ID 迁入 `main.local.yaml` 并置 `admin.enabled=true`，否则 `?` 管理命令停用（fail-closed）。
- **provider.yaml 模板化**（pkg/approot-ro）：tracked `provider.yaml`/`provider.example.yaml` 不再含部署侧网关 `baseUrl`，占位只写在注释里、字段整体省略——loader 因此保留框架默认 baseUrl，kilo 插件把框架默认映射为其官方默认端点，占位永不被当真实 endpoint 连接。部署专属网关写卷上 `provider.local.yaml`（gitignored overlay，递归覆盖）或 `AI_BASE_URL` env。已有部署升级：卷上已有 `provider.yaml` 不被 seed 覆盖（fill-missing，含原网关照常生效）；树内布局 `git pull` 后若原网关只写在 tracked `provider.yaml` 里，需把它迁入 `provider.local.yaml` 或 `AI_BASE_URL`，否则改走 kilo 官方默认端点。参考示例同批清理：`config.example.json` 的 `api_base` 与 `models/multi-provider.example.yaml` 的 kilo profile 改官方端点，`models/*.example.yaml` 的 NIM profile 改 NVIDIA 官方端点。
- **种子源**：`MOHO_SEED_DIR`/`seedDir` 选项可指任意只读模板树，默认 `<APP_ROOT>/data` 不变。Docker 镜像单份种子：Dockerfile 按 `SEED_FILES` 名单逐个 `COPY data/<file> data-seed/<file>`（allowlist-only，`.dockerignore` 对 `data/` 默认拒绝、只有名单内文件进构建上下文）+ `ENV MOHO_SEED_DIR=/app/data-seed`，镜像内不再有 `/app/data`；entrypoint 兼容旧布局（无 `data-seed/` 时回退 `<APP_ROOT>/data` 为种子源、旧软链/有状态 `/app/data` 采用逻辑不变、`MOHO_DATA_LINK=0` 树内布局在新镜像里由 entrypoint 首跑 seed + 应用 fill-missing 共同补齐）。entrypoint 首跑只把 allowlist 模板（与 `SEED_FILES` 同名单，符号链接拒绝）拷到**空** DATA_DIR——examples 等非 allowlist 文件不再进卷，部署者本地 `.env*`/overlay/数据库即使混进种子树也不会被拷；之后每次启动由应用 allowlist fill-missing 接管。三份名单（Dockerfile/entrypoint/`.dockerignore`）与 `SEED_FILES` 的一致性由 `src/core/deploy-hardening.test.ts` 锁定。
- **Fill-missing only**：每次启动补缺失文件，`COPYFILE_EXCL` 保证已存在文件永不覆盖（并发写也安全）；用户改动跨重启/升级保留。
- **版本标记** `<DATA_DIR>/.moho-seed.json`：`{seedVersion, seededAt, files[]}`。`SEED_VERSION` 在 manifest 或模板有运营可见变化时递增；标记只记录「这卷最后按哪版 seed 过」，**不触发覆盖**。
- **升级合并规则**：新版新增模板→下次启动自动补齐；新版修改已有模板→不自动合并，用户文件保持原样，运营按 marker 版本对照 APP_ROOT 模板手动合并（config 类文件本就有 `*.local.yaml` overlay 机制，模板变更主要影响新装）。这是刻意选择：自动三方合并 YAML/JSON 的风险大于收益。
- **源缺失容忍**：manifest 源文件不存在时记入 `missing` 跳过，不阻断启动；seed 整体失败在 boot 只 warn（卷真不可写时 storage init 仍 fail-closed）。
- **树内 no-op**：SEED_DIR 与 DATA_DIR 为同一目录时（默认布局两者都是 `<APP_ROOT>/data`）不拷贝、不写 marker，历史布局与 git 状态零变化；树内 DATA_DIR 配**不同** SEED_DIR（如 Docker `MOHO_DATA_LINK=0` 对单份 `data-seed/`）则 fill-missing seed 进 `<APP_ROOT>/data` 并写 marker。
- 未 seed：`.gitkeep` 占位、`models/*.example.yaml` 参考示例、`prompts/moho-persona-acceptance.local.md`（operator 本地笔记）。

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

（Discord 网关真实连接不在冒烟范围：模板无 token/ID，冷启动只验 seed→loader→admin 面，见下。）

第三刀验证 `src/core/data-dir-runtime.test.ts`（10 测试）+ `plugins/devtools/devtools.test.ts` 新增 1 测试：

- `resolveLogsDir/resolveSecretsDir`：默认/显式 in-tree 保持 APP_ROOT 路径，外部 DATA_DIR 落卷内，显式赢 env；
- `MOHO_DATA_DIR` 指向临时目录：emotion/persona-ab/archiver/catalog/public-relationships/world/device/affinity/world-storage 写入全部落 DATA_DIR 且 APP_ROOT 目录为空；legacy world JSON 从 DATA_DIR 导入；
- 显式 `dataDir` 赢 env；共享 Storage 时 world/device 不建第二 DB 文件且 `close()` 不关主连接；pipeline `stateRoot+dataDir+storage` 读到卷内 world 状态且 APP_ROOT 无文件；
- 默认布局：各 store 路径逐字为 `<root>/data/...`，setup 建 `<root>/logs` + `<root>/.secrets`（0700）且 `directoriesCreated` 标签不变；外部 DATA_DIR 时 setup 只在卷内建 logs/.secrets（0700），APP_ROOT 为空；
- devtools `!换人` 并集列出 DATA_DIR 与 APP_ROOT 两处 prompts。

种子模板化验证 `src/core/seed-templates.test.ts`（11 测试）+ `scripts/docker-entrypoint.test.sh`（34 检查）：

- `resolveSeedDir` 优先级：默认 `<root>/data`、env 赢默认、显式赢 env、相对值相对 APP_ROOT、空白视为未设；
- `MOHO_SEED_DIR` 指向单份种子树且 `<root>/data` 不存在时 seed 全 allowlist、marker 版本 2、种子源里的 `.env.local`/`config.json`/acceptance.local decoy 不过卷；显式 `seedDir` 赢 env；树内 DATA_DIR + 不同 SEED_DIR 会 seed、两者相同 no-op；
- 人格决策：allowlist 含 14 个 `prompts/*.txt` + 2 个 prompt-source、不含 acceptance.local/`.gitkeep`；allowlist 全部 tracked 文件存在且无 snowflake；用户改过的人格文件 re-seed 不覆盖、删掉的补齐；
- main.yaml 模板：无 snowflake，loader 解析为 admin 关/空 ID 列表/无 logChannelId/空 token（占位不连接）；
- 空卷冷启动冒烟（进程级、不跑 docker）：临时 APP_ROOT 副本（只有 `data-seed/` + `webui/`，无 `data/`）+ 空 DATA_DIR，env 按镜像方式注入，seed 26 文件 → loader 读到 main bot 与 seeded system prompt → AdminServer `/api/setup/status` 200 `initialized:false`（v1 setup-status 亦可达），且 `<APP_ROOT>/data` 全程未被创建；
- entrypoint 模拟：单份种子首跑 seed 且不重建 `/app/data`、`MOHO_SEED_DIR` 导出给应用、`MOHO_DATA_LINK=0` 树内 seed、旧布局（只有 `data/`）种子源回退、显式 `MOHO_SEED_DIR` 优先，旧软链/冲突/有状态采用等既有场景不回归。

APP_ROOT 只读收尾验证（pkg/approot-ro）：`src/core/app-root-readonly.test.ts`（2 测试）+ `src/operator/tools.test.ts` 新增 5 测试：

- 只读冒烟：临时 APP_ROOT（只有 `data-seed/`+`webui/`+package 元数据+openapi，无 `data/`）递归 chmod 555/444，空 DATA_DIR 经 env 注入；seed 26 文件 → loader 读到 main bot 且 `ai.baseUrl` 为框架默认（provider 占位不连接、模板无部署网关）→ SQLite storage 落卷 → AdminServer legacy 与 v1 setup-status 形状一致（`initialized:false, setup_required:true, users:0`，裸 AdminServer 无 v1Auth hook 时走 auth 域真 handler）→ v1 setup 初始化（`.env.local` 落卷）→ backups 列表/logs history/chat sessions/trace history/files upload-init 均 200、webui 静态 200；`mohobot.db`/`chat.db`/`files.db`/`trace.db` 全在卷上，APP_ROOT 树快照（路径+内容哈希）前后逐字一致且 `data/` 未被创建。快照断言在 root 跑测试、chmod 不生效时也能抓写。
- provider 迁移：卷上已有 `provider.yaml`（含部署网关）seed 时 kept 不覆盖。
- operator config：显式 `dataDir` 与 `MOHO_DATA_DIR` 两种注入都写卷上 `config/` 且不建影子 `<APP_ROOT>/data`；默认布局仍写树内；白名单拒绝前缀外/`.env*`/穿越/绝对路径/非 yaml-json/DB 且拒绝时两根都不建目录；`<DATA_DIR>/config/` 下符号链接目录与文件读写均拒绝、目标文件不被创建/读出。
- v1 setup-status 一致性：裸 AdminServer 经 registry 走 auth 域真 handler（`#v1Deps` 已带 `setup`），与 legacy 一致，seed/只读冒烟均精确断言；旧 `astrbot-v1.ts` 形状兜底（曾硬编码 `initialized:true`，仅直调 AdminApiRouter 可达）已随死代码清理整文件删除：其 46 条分支全部已有 registry 真域路由，AdminApiRouter 对 `/api/v1/*` 直调一律 404 fail-closed，不再发明状态。
