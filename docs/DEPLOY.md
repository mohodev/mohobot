# MohoBot 部署

MohoBot 本质是一个 Node.js 应用。**主部署形态是本地常驻机器**（Discord 网关需要
常驻连接）；Docker 镜像与 Maritime 只是兼容目标，用于可选/演示部署，不改变核心
行为，也不要为了它们改核心逻辑。

两条路径共用同一套状态布局：一切可变状态（config、characters、SQLite、运行时
状态、logs、`.secrets`）都经 `resolveDataDir` 落在 `MOHO_DATA_DIR` 之下
（`src/core/data-dir.ts`，盘点与迁移细节见 `docs/DATA_DIR.md`）。未设
`MOHO_DATA_DIR` 时默认 `<APP_ROOT>/data`，即历史布局；容器镜像预设
`MOHO_DATA_DIR=/data/mohobot-data`，状态原生落在 `/data` 卷上，不再靠
`/app/data` 软链。

## 1. 本地常驻（主部署）

要求 Node.js >= 22.12。

```bash
npm ci
npm run build        # 编译 dist/ 并把 dashboard 构建进 webui/
npm run setup -- --non-interactive   # 幂等：生成 data/.env.local（含 admin token）、目录与 SQLite
npm start            # node app.js，加载 dist/
```

- 管理控制台默认绑定 `127.0.0.1:3210`，远程访问请走 HTTPS 反向代理，不要直接
  把 admin 端口暴露到公网。
- 常驻守护可用 pm2（仓库根 `ecosystem.config.cjs`，路径由配置文件所在目录
  推导、任意 checkout 位置可用；要指向别的代码树就在 `pm2 start` 时设进程
  环境 `MOHO_ROOT`，状态拆到树外设 `MOHO_DATA_DIR`，pm2 日志随之落
  `<DATA_DIR>/logs/`）或 systemd；进程内已有 Supervisor 与热重载，守护工具
  只做进程级拉起，不要开 watch。
- 默认布局所有可变状态都在 `data/`，备份/迁移就是备份整个 `data/`。也可以把
  状态拆到代码树外：进程环境设 `MOHO_DATA_DIR=/srv/mohobot-data`（必须是进程
  环境变量，写进 `.env.local` 不生效，因为解析发生在读 `.env*` 之前），首次
  启动会 seed 模板（fill-missing，永不覆盖已有文件）；已有部署迁移需手动把旧
  `data/` 内容拷过去，seed 只补模板、不搬用户文件。备份对象随之变成该目录。
- 密钥只走环境变量（`data/.env`、`data/.env.local` 或进程环境），不进 YAML。

### 自更新与重启（受控，默认关）

生产更新的正道是宿主流程：`npm run check-update` 只看不改，
`npm run update` 在已验证 SQLite 备份先行、ff-only 合并的前提下跑
`npm ci/setup/preflight/typecheck/test/build`，失败打印恢复点，
不自动 reset/restore。dashboard 的 `POST /api/v1/updates/core|dashboard`
默认拒绝（409 + 上述步骤）；只有运维显式设
`MOHO_ALLOW_DASHBOARD_UPDATE=1`（进程环境，默认关）后，管理员经
dangerous confirmation + `confirmed=true` 才能从 dashboard 触发同一条
宿主脚本（detached 子进程，预检脏树/ahead·分叉/锁，任务记录
`<dataDir>/update-task.json`、日志 `<dataDir>/logs/update-*.log`，
`GET /api/v1/updates/progress/{task_id}` 查状态）。绝不静默自更新、
绝不自动重启：更新完成后进程仍跑旧代码，重启是独立显式步骤。
Docker/Maritime 镜像内无 git 树与 `scripts/`，apply 明示拒绝，
升级靠重建镜像/平台重新部署。`POST /api/v1/pip/install` 恒拒绝：
Node 运行时无 Python 消费者，插件依赖走 npm。

`POST /api/v1/system/restart` 同理默认拒绝；设
`MOHO_ALLOW_DASHBOARD_RESTART=1` + confirmation + `confirmed=true`
后回 202 并对自身发 `SIGTERM`，走既有优雅关停以退出码 0 结束，
靠监督者拉起：pm2 `autorestart`（`ecosystem.config.cjs`）会拉起；
systemd 需 `Restart=always` 或 `on-success`（`on-failure` 不拉起
exit 0）；Docker 需 `--restart always/unless-stopped`
（`on-failure` 同样不拉起）；无监督者裸跑则进程退出后停下。
Maritime 上进程退出把生命周期交给平台，拉起时机是平台语义，
优先用平台重启/重新部署，不要依赖该端点。

## 2. Docker（可选）

仓库根 `Dockerfile` 为三阶段构建：

1. `builder`：全 workspace `npm ci` + `npm run build`（tsc + dashboard → `webui/`）。
2. `prod-deps`：只装根目录生产依赖（剥离 dashboard workspace 后仍由同一
   `package-lock.json` 钉版本），`better-sqlite3` 在镜像内从源码编译，
   不下载预编译包。
3. `runtime`：`node:22-bookworm-slim` + `ca-certificates` + `gosu`，只带
   `dist/`、`webui/`、生产 `node_modules` 与一份 `data-seed/` 种子模板
   （约 228K；`MOHO_SEED_DIR=/app/data-seed` 使其同时是应用原生 seed 与
   入口脚本首跑 seed 的来源，镜像内不再有 `/app/data`）。种子是
   allowlist-only：Dockerfile 按名逐个 `COPY` 模板文件（与
   `src/core/data-dir.ts` 的 `SEED_FILES` 同一份名单）、`.dockerignore`
   对 `data/` 默认拒绝（只有名单内文件进构建上下文，builder 阶段亦然）、
   入口脚本首跑也只拷名单内文件——部署者本地 `data/` 里的 `.env*`、
   `*.local.*` overlay、数据库、私人笔记不会被种子进镜像或数据卷。

```bash
docker build -t mohobot .
docker run -d --name mohobot \
  -p 127.0.0.1:3210:3210 \
  -e PORT=3210 \
  -e MOHO_ADMIN_TOKEN=<预置主密钥> \
  -e DISCORD_TOKEN=<bot token> \
  -v mohobot-data:/data \
  mohobot
```

注意 `-p 127.0.0.1:3210:3210` 只把端口发布到宿主机 loopback；admin 控制台
权限很高，不要发布到 `0.0.0.0` 裸奔公网，远程访问走 HTTPS 反代或隧道。

### 数据布局与迁移

- 镜像预设 `MOHO_DATA_DIR=/data/mohobot-data`（不是 `/data` 本身）：旧软链
  部署的状态本来就在 `/data/mohobot-data`，已有卷零迁移；`TMPDIR=/data/tmp`
  与平台的 `HOME=/data` 也留在状态树之外，备份就是备份这一个目录。只需挂
  一个 `/data` 卷即可持久化全部状态。
- 首跑：入口脚本在数据目录为空时把 `data-seed/` 的 allowlist 模板
  seed 进去（含人格 prompt 库，名单外文件一律不拷、符号链接拒绝）；
  之后每次启动应用原生 `seedDataDir` 从同一 `MOHO_SEED_DIR`
  只 fill-missing 补 allowlist 模板（seed v2 起含人格库与来源记录），
  永不覆盖用户文件，升级新增模板自动补齐、改动过的模板不自动合并
  （按 `<DATA_DIR>/.moho-seed.json` 的版本标记手动比对）。种子
  `config/bots/main.yaml` 不含部署 Discord ID 且 admin 默认关，真实 ID
  写卷上 `config/bots/main.local.yaml` 后再启用（见 docs/DATA_DIR.md §7）。
- 旧部署兼容（不丢状态）：`/app/data` 是旧入口脚本留下的软链、或有用户状态
  的真实目录（卷直接挂在 `/app/data`、旧只读根回退）时，若解析出的数据目录
  仍为空，入口脚本会采用旧位置并打警告；两边都有状态时用解析目录、旧目录
  原样保留。入口脚本不再新建软链，已有软链不删除（残余 `<root>/data` 读
  路径仍能看到同一份状态）。旧变量 `MOHO_PERSIST_DATA_DIR`（改持久化路径）
  与 `MOHO_DATA_LINK=0`（关掉持久化、状态回树内 `/app/data`）在
  `MOHO_DATA_DIR` 未改动时仍被 honoured，但新部署请直接用 `MOHO_DATA_DIR`。
- 数据目录建不了/不可写时入口脚本直接报错退出（fail-closed），不再静默
  回退到镜像层——那会在容器重建时丢状态，比不启动更糟。

### 非 root 运行

镜像故意没有 `USER` 指令：入口脚本以 root 启动只做建目录与 chown（把旧
root 运行留下的卷一次性迁移给 `node` 用户，顶层目录已属 `node` 时跳过
递归 chown，稳态启动 O(1)），随后用 `gosu` 降权到 `node`（uid 1000）再
exec 应用。应用本体（含 better-sqlite3）只需要写 `MOHO_DATA_DIR` 与
`TMPDIR`，`/app` 对它只读。

- 卷已是 `node` 所有时可用 `docker run --user node` 直接非 root 启动；
  卷不可写时入口脚本会明确报错并说明先以 root 启动一次完成迁移。
- `MOHO_RUN_AS_USER=root` 是显式逃生口（会打警告），仅供调试；改
  `MOHO_RUN_AS_USER=<其他用户>` 需该用户存在于镜像内。

### 入口脚本（`scripts/docker-entrypoint.sh`）还做了什么

- `/etc/hosts` 缺 `localhost` 时补 `127.0.0.1 localhost`（只读则跳过）。
- `TMPDIR` 默认 `/data/tmp`（不可写时回退 `/tmp` 并警告；Maritime 的
  `/tmp` 是内存盘，大临时文件会吃 RAM）。
- 端口映射：注入了 `$PORT` 时（Maritime 如此），入口脚本默认
  `MOHO_ADMIN_PORT=$PORT`、`MOHO_ADMIN_HOST=0.0.0.0`（两者都可被显式
  环境变量覆盖）。不注入 `$PORT` 时保持应用默认 `127.0.0.1:3210`——注意
  此时容器内 loopback 绑定无法通过 `docker -p` 从宿主机访问，所以本地
  Docker 用法要么传 `-e PORT=3210`（如上），要么显式设
  `MOHO_ADMIN_HOST=0.0.0.0`。
- 逻辑测试：`bash scripts/docker-entrypoint.test.sh` 用临时目录模拟
  seed（种子树里放 `.env.local`/数据库/overlay/符号链接等诱饵，断言
  只拷 allowlist）/ 旧软链迁移 / 已有数据 / 双边冲突 / 旧 opt-out /
  TMPDIR 回退，不需要 Docker；Dockerfile / 入口脚本 / `.dockerignore`
  三份名单与 `SEED_FILES` 的一致性由
  `src/core/deploy-hardening.test.ts` 锁定。

### admin 非 loopback 绑定与首跑 setup 安全

admin server 默认拒绝非 loopback 绑定（防误暴露）。容器/Maritime 场景需要
绑 `0.0.0.0` 时，必须显式 opt-in：`MOHO_ADMIN_ALLOW_NON_LOOPBACK=1`
（入口脚本在检测到非 loopback host 时会自动默认打开，因为这代表操作者已
明确要求；直接跑 `node app.js` 时需自己设置）。

**首跑抢注警告**：未预置 `MOHO_ADMIN_TOKEN` 时首启进入 setup 向导，谁先
访问谁就能完成初始化并拿到主密钥。非 loopback 部署必须预置
`MOHO_ADMIN_TOKEN`（env secret），或在完成 setup 前保持部署私有（private
+ share link）；入口脚本在「非 loopback + 未预置 token」组合下会打警告，
但不拒绝启动。同理 `POST /chat` 等契约端点在非 loopback 下必须配
`MOHO_MARITIME_CHAT_TOKEN`，未配时只允许 loopback 对端（见 §3.1）。

### 健康检查

镜像带 `HEALTHCHECK`，探活免鉴权的 `GET /health`（极简 `{status:"ok"}`、
无副作用，只证明 admin HTTP 在应答）。带鉴权的 readiness 是
`GET /readyz`，`/api/admin/health` 仍需 admin 鉴权。

### 备份

- Docker/Maritime：备份 `/data/mohobot-data`（即 `MOHO_DATA_DIR`）整个
  目录；含 SQLite（`mohobot.db` 等）、config、`.env*`、characters、
  logs、`.secrets`。热备 SQLite 请用其 backup 机制或先停容器再拷，
  不要在写入中直接拷 db+wal 文件组。`/data/tmp` 不需要备份。
- 本地常驻：备份 `data/`（或自定义的 `MOHO_DATA_DIR`），同上。

### 环境变量清单（部署相关）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | 无 | 平台注入（Maritime）；入口脚本映射为 admin host/port。本地 Docker 需自传或改设 `MOHO_ADMIN_HOST`。不要在 Maritime 上自设 `PORT` |
| `MOHO_DATA_DIR` | 镜像内 `/data/mohobot-data`；本地 `<APP_ROOT>/data` | 全部可变状态根目录。必须是进程环境变量；相对值相对 `MOHO_ROOT` 解析 |
| `MOHO_ADMIN_TOKEN` | 无 | 预置 admin 主密钥（env secret），防首跑 setup 抢注；非 loopback 部署必设 |
| `MOHO_MARITIME_CHAT_TOKEN` | 无 | `POST /chat`、`GET /schedules`、`GET /readyz` 的 token；未设时仅 loopback 可调用 |
| `MOHO_SCHEDULER_MODE` | `in-process` | `maritime` 时不跑进程内轮询，靠平台按 `/schedules` 唤醒（见 §3.1）；本地常驻保持默认 |
| `MOHO_ADMIN_HOST` / `MOHO_ADMIN_PORT` | `127.0.0.1` / `3210` | admin 监听；`PORT` 注入时入口脚本默认 `0.0.0.0:$PORT` |
| `MOHO_ADMIN_ALLOW_NON_LOOPBACK` | 无 | 非 loopback 绑定的显式 opt-in；入口脚本在 host 非 loopback 时自动默认 `1` |
| `TMPDIR` | 镜像内 `/data/tmp` | 临时文件目录；不可写时入口脚本回退 `/tmp` |
| `MOHO_RUN_AS_USER` | `node` | 入口脚本降权目标；`root` 为调试逃生口 |
| `MOHO_PERSIST_DATA_DIR` / `MOHO_DATA_LINK` | 无 | 旧软链时代的兼容变量，新部署用 `MOHO_DATA_DIR` |
| `MOHO_ALLOW_DASHBOARD_UPDATE` | 无（关） | `1` 时允许 dashboard 触发受控自更新（仅 git 检出部署；见 §1 自更新与重启） |
| `MOHO_ALLOW_DASHBOARD_RESTART` | 无（关） | `1` 时允许 dashboard 触发优雅重启（SIGTERM + exit 0，靠监督者拉起；见 §1） |

其余应用密钥（Discord/provider 等）同样只走 env secret，见 setup 生成的
`.env.example`。

### 已知构建坑

- `dashboard/vite.config.ts` 引用仓库外 sibling AstrBot 检出的
  `../astrbot/core/utils/t2i/template/shiki_runtime.iife.js`。该文件不在本
  仓库内，Vite 插件会 warn 并跳过该 t2i 资产，构建照常成功，只是镜像里
  没有这个 shiki runtime 资产（t2i 相关功能受影响）。不要为了它把
  AstrBot 检出塞进构建上下文。
- dashboard 构建含字体子集化与 webfont 下载，构建机需要能访问 npm
  registry 与字体源；离线构建未验证。

## 3. Maritime 兼容清单现状

Maritime 是兼容目标（可选/演示部署），不是主部署：当前 plan 不卖
always-on，闲置会睡眠，Discord 网关常驻靠本地主部署解决，睡眠不构成
主部署阻塞。仓库根 `maritime.json` 只写了平台文档明确记载的字段
（`name`；文档称该文件含 name/template/persona/env keys，但未公布完整
schema，template/persona/env 的确切键名与形状、以及 port/health 路径
是否可在此声明，均需平台侧确认后再补，不要编造字段）。契约绑定靠
Dockerfile + 环境变量 + §3.1 端点，不靠该文件。注意 `.maritime/`
（机器本地 link）应 git-ignore（平台文档如此要求），当前仓库
`.gitignore` 尚未包含它，已在 `.dockerignore` 中排除。

清单逐项现状：

| 项 | 现状 |
|---|---|
| 仓库根多阶段 Dockerfile，Node >= 22.12 | ✅ `node:22-bookworm-slim` 三阶段 |
| ca-certificates | ✅ builder/prod-deps/runtime 均装 |
| better-sqlite3 镜像内编译 | ✅ prod-deps 阶段 `node-gyp rebuild --force_build=1`（v13 自带 prebuilds，普通 install 不会编译，见 Dockerfile 注释） |
| CMD exec 形式、禁 shell 字符串 | ✅ `CMD ["node", "app.js"]`，入口脚本 `exec "$@"` 转发信号。⚠️ 平台文档称 micro-VM init 会把 CMD 拍平重执行；`ENTRYPOINT` 是否被 honoured 需平台侧确认——若被绕过，`$PORT` 映射/localhost/降权都会失效（应用本身不读 `PORT`，只认 `MOHO_ADMIN_PORT`），届时需把映射下沉到应用入口 |
| 启动写 `127.0.0.1 localhost` 到 `/etc/hosts` | ✅ 入口脚本，幂等、只读时跳过 |
| `.dockerignore` 防 db/.env/node_modules/.git 入镜像 | ✅ 见仓库根 `.dockerignore`（含 `.maritime/`） |
| 监听 `0.0.0.0:$PORT` | ✅ 入口脚本映射 `$PORT` → admin host/port；非 loopback 需 `MOHO_ADMIN_ALLOW_NON_LOOPBACK=1`（入口脚本自动默认）。⚠️ trusted-proxy 语义（转发头信任、share-link cookie 与 dashboard session 关系）未做，当前是直绑 |
| 持久化只靠 `/data` | ✅ 原生 `MOHO_DATA_DIR=/data/mohobot-data`（config/characters/运行时状态全走 `resolveDataDir`），入口脚本首跑 seed + 应用 fill-missing seed；旧软链/旧卷自动采用不丢状态。不再依赖软链 |
| 非 root 运行 | ✅ 入口脚本 root 建目录/chown 后 `gosu` 降权到 `node`；`--user node` 亦可（卷需已属 node）。镜像无 `USER` 指令，原因见 §2 |
| `TMPDIR` 指 `/data` 下 | ✅ 默认 `/data/tmp`，不可写回退 `/tmp` 并警告 |
| `HOME=/data` | 平台已设；镜像不覆盖，入口脚本降权前对 HOME 顶层 chown |
| `GET /health` 免鉴权 | ✅ 极简 `{status:"ok"}`、无副作用；镜像 `HEALTHCHECK` 已切到它；带鉴权 readiness 为 `GET /readyz` |
| `POST /chat` BYO 契约 | ✅ 走正式 pipeline（记忆/插件不绕过）、自有 token + 限流、慢任务下轮交付，见 §3.1 |
| `GET /schedules` | ✅ future tasks 唤醒清单 + interval 任务形状；调度模式互斥开关见 §3.1 |
| 睡眠与 Discord 网关 | 按主部署决策接受：Maritime 上网关会随睡眠断开，唤醒重连/消息回补未做 |
| Secrets 走 env secrets | ✅ 应用本就只从环境读密钥；admin 主密钥可由 `MOHO_ADMIN_TOKEN` 预置 |
| setup 预置防抢注 | ⚠️ 可预置 `MOHO_ADMIN_TOKEN`；未预置时入口脚本警告，但不拒绝启动，public 部署前必须预置并保持 private + share link |
| 日志打 stdout/stderr | ✅ pino 输出到 stdout |
| 镜像体积 / 内存规格 | spike 已量镜像体积（见提交说明）；2GB 基础规格内存未实测，本轮亦未跑 docker build（见 §4） |

### 3.1 Maritime 契约端点（/health、/chat、/schedules、/readyz）

四个端点都在 admin 端口根路径（不在 `/api` 下），本地常驻部署同样可用，
不改变核心行为。实现：`src/admin/maritime.ts` + `src/admin/server.ts`
分发 + `BotRuntime.maritimeChat`。

| 端点 | 鉴权 | 行为 |
|---|---|---|
| `GET /health` | 免鉴权 | 极简 `200 {status:"ok"}`，无副作用（不写审计、不触发唤醒、不读状态），只证明进程 HTTP 在应答 |
| `GET /readyz` | token/loopback | 带鉴权分级 readiness：`ready`（200）需运行中 bot 同时有真 gateway 连接与真 provider；能聊但 gateway 为控制台兜底/未连接为 `degraded`（503），mock provider/未运行为 `not_ready`（503）；含 `chat_ready`/`gateway_ready` 与 per-bot `gateway_state`/`gateway_fallback` 明示 |
| `POST /chat` | token/loopback + 限流 | 见下；无运行中真 provider 时诚实拒绝 `503 {code:"provider_unavailable"}`（与 webchat 一致），不回罐头/mock 回复、不回显内部注入防护内容 |
| `GET /schedules` | token/loopback | future tasks（pending，含 `next_run_at`）+ 进程内 interval 任务（`next_run_at:null`）的唤醒清单；不暴露 payload |

**鉴权**：`MOHO_MARITIME_CHAT_TOKEN`（env secret）配置后，`/chat`、
`/schedules`、`/readyz` 要求请求头 `x-maritime-token: <token>` 或
`Authorization: Bearer <token>`（常数时间比较）。未配置时仅 loopback
对端可调用，非 loopback 返回 503 并说明需配置 token——绝不裸开烧额度。
注意：同机反向代理会让所有请求看起来都是 loopback，经代理暴露时必须
配置 token，不要依赖 loopback 判断。

**POST /chat** 请求 `{message, source, conversation_id, context}`，
响应 `200 {response, conversation_id, pending}`：

- `message` 必填（≤4000 字符）；`conversation_id` 映射 pipeline session
  channel（同会话记忆连续），`source` 映射作者身份；作者永不是 bot
  manager，admin 文本命令在此面关闭。
- 走正式 `MessagePipeline`（守卫、插件钩子、session/记忆、回复路径与
  Discord DM 一致），回复被捕获回 HTTP，不发往 Discord 网关；不是
  debug-chat 的隔离旁路。
- `context` 仅为契约兼容而接受，随即丢弃：不落盘、不进日志、不进
  prompt。审计只记路由结果，不记消息内容。
- 限流：每对端地址默认 20 次/分钟（`MOHO_MARITIME_CHAT_RATE_PER_MINUTE`），
  超限 429 + `Retry-After`；单会话待处理上限 5。
- 30 秒预算：默认等 25 秒（`MOHO_MARITIME_CHAT_TIMEOUT_MS`，上限钳 29 秒），
  超时先回 `{response:"正在处理中…", pending:true}`，慢任务在后台继续，
  回复在同会话下一次 POST 时交付（按序一问一答）。

**调度互斥**（`MOHO_SCHEDULER_MODE`，默认 `in-process`）：

- `in-process`（本地常驻主部署）：FutureTaskRunner 进程内轮询定时器
  执行到期任务；`/schedules` 只是只读清单，平台不要再据此唤醒双跑。
- `maritime`（兼容部署）：不启动轮询定时器，进程睡眠期间不执行；
  平台按 `/schedules` 的 `next_run_at` 唤醒后，`/chat` 或 `/schedules`
  请求触发一次 `pollOnce()`（含租约回收）执行到期任务。future task 的
  原子 claim 仍防双跑。进程内 interval 任务（world-tick、housekeeping
  等）在两种模式下都只在进程醒着时跑，睡眠期间会漏拍，属尽力而为；
  需要准时唤醒的工作应建模为 future task。

## 4. 剩余事项（未实测 / 待确认）

- **本轮未跑 docker build**（构建机根盘紧张）：Dockerfile 只做了静态核查，
  入口脚本只做了临时目录模拟测试。镜像能否构建、首跑 seed、降权后
  better-sqlite3 加载、`/health` 探活，都需在有余量的机器上实测一遍
  `docker build` + 空卷冷启动 + 旧卷升级启动。
- **2GB 内存规格未实测**：Maritime 基础规格下 dashboard + 网关 + pipeline
  的常驻内存与睡眠唤醒行为未知；`/tmp` 内存盘已用 `TMPDIR=/data/tmp`
  规避，大文件/缓存不要写 `/tmp`。
- **平台侧待确认**：`maritime.json` 完整 schema（template/persona/env
  键名与形状、port/health 声明方式）；micro-VM init 是否 honoured
  `ENTRYPOINT`（见 §3 表格）；`/data` 卷的初始属主（影响降权 chown 是否
  需要、以及平台若强制非 root uid 时卷是否可写）。
- **应用侧缺口**（不在本包范围）：operator 工具的 `data/config/` 前缀
  语义（已评估未改，安全边界单独评审）见 `docs/DATA_DIR.md` §6；
  `MOHO_SEED_DIR` 单份种子与种子模板化已落地（同文件 §7）。
  APP_ROOT 只读冒烟（`--read-only` + 只挂 `/data`）亦待实测：残余
  `<root>/data` 写路径在只读根下会失败，需逐个确认是可接受降级还是漏迁。
