# MohoBot 部署

MohoBot 本质是一个 Node.js 应用。**主部署形态是本地常驻机器**（Discord 网关需要
常驻连接）；Docker 镜像与 Maritime 只是兼容目标，用于可选/演示部署，不改变核心
行为，也不要为了它们改核心逻辑。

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
- 常驻守护可用 pm2（仓库根 `ecosystem.config.cjs`，注意把其中的绝对路径改成
  本机路径）或 systemd；进程内已有 Supervisor 与热重载，守护工具只做进程级
  拉起，不要开 watch。
- 所有可变状态都在 `data/`（配置、`.env*`、提示词、SQLite、日志缓存），
  备份/迁移就是备份整个 `data/`。
- 密钥只走环境变量（`data/.env`、`data/.env.local` 或进程环境），不进 YAML。

## 2. Docker（可选）

仓库根 `Dockerfile` 为三阶段构建：

1. `builder`：全 workspace `npm ci` + `npm run build`（tsc + dashboard → `webui/`）。
2. `prod-deps`：只装根目录生产依赖（剥离 dashboard workspace 后仍由同一
   `package-lock.json` 钉版本），`better-sqlite3` 在镜像内从源码编译，
   不下载预编译包。
3. `runtime`：`node:22-bookworm-slim` + `ca-certificates`，只带 `dist/`、
   `webui/`、生产 `node_modules` 与 `data/` 种子（`data-seed/`）。

```bash
docker build -t mohobot .
docker run -d --name mohobot \
  -p 127.0.0.1:3210:3210 \
  -e PORT=3210 \
  -e MOHO_ADMIN_TOKEN=<部署主密钥> \
  -e DISCORD_TOKEN=<bot token> \
  -v mohobot-data:/data \
  mohobot
```

注意 `-p 127.0.0.1:3210:3210` 只把端口发布到宿主机 loopback；admin 控制台
权限很高，不要发布到 `0.0.0.0` 裸奔公网，远程访问走 HTTPS 反代或隧道。

### 入口脚本（`scripts/docker-entrypoint.sh`）做了什么

- `/etc/hosts` 缺 `localhost` 时补 `127.0.0.1 localhost`（只读则跳过）。
- `TMPDIR` 默认 `/data/tmp`（不可写时回退 `/tmp`）。
- 持久化：应用目前仍读写 `$MOHO_ROOT/data`（`DATA_DIR` 尚未拆分，见 §4），
  入口脚本在首次启动时把镜像内 `data-seed/` 种子复制到 `/data/mohobot-data`
  （仅当目标为空，永不覆盖已有状态），再把 `/app/data` 软链过去。因此
  **只需挂一个 `/data` 卷即可持久化全部状态**。直接把卷挂到 `/app/data`
  也支持（同样只在为空时种子化）。`MOHO_DATA_LINK=0` 可关掉软链逻辑，
  `MOHO_PERSIST_DATA_DIR` 可改持久化目标路径。
- 端口映射：注入了 `$PORT` 时（Maritime 如此），入口脚本默认
  `MOHO_ADMIN_PORT=$PORT`、`MOHO_ADMIN_HOST=0.0.0.0`（两者都可被显式
  环境变量覆盖）。不注入 `$PORT` 时保持应用默认 `127.0.0.1:3210`——注意
  此时容器内 loopback 绑定无法通过 `docker -p` 从宿主机访问，所以本地
  Docker 用法要么传 `-e PORT=3210`（如上），要么显式设
  `MOHO_ADMIN_HOST=0.0.0.0`。

### admin 非 loopback 绑定

admin server 默认拒绝非 loopback 绑定（防误暴露）。容器/Maritime 场景需要
绑 `0.0.0.0` 时，必须显式 opt-in：`MOHO_ADMIN_ALLOW_NON_LOOPBACK=1`
（入口脚本在检测到非 loopback host 时会自动默认打开，因为这代表操作者已
明确要求；直接跑 `node app.js` 时需自己设置）。

安全提醒：未预置 `MOHO_ADMIN_TOKEN` 时首启进入 setup 向导，谁先访问谁就能
完成初始化并拿到主密钥。非 loopback 部署请预置 `MOHO_ADMIN_TOKEN`（env
secret），或在完成 setup 前保持部署私有。入口脚本在这种组合下会打警告。

### 健康检查

镜像带 `HEALTHCHECK`，探活公开的 `GET /api/setup/status`（只证明 admin
HTTP 在应答）。另有 Maritime 契约的免鉴权 `GET /health`（极简、无副作用），
见 §3.1；带鉴权的 readiness 是 `GET /readyz`，`/api/admin/health` 仍需
admin 鉴权。

### 已知构建坑

- `dashboard/vite.config.ts` 引用仓库外 sibling AstrBot 检出的
  `../astrbot/core/utils/t2i/template/shiki_runtime.iife.js`。该文件不在本
  仓库内，Vite 插件会 warn 并跳过该 t2i 资产，构建照常成功，只是镜像里
  没有这个 shiki runtime 资产（t2i 相关功能受影响）。不要为了它把
  AstrBot 检出塞进构建上下文。
- dashboard 构建含字体子集化与 webfont 下载，构建机需要能访问 npm
  registry 与字体源；离线构建未验证。
- 种子只在目标为空时复制：镜像升级带来的新种子文件（新提示词/配置示例）
  不会自动合并进已有 `/data`，需手动比对 `data-seed/`。

## 3. Maritime 兼容清单现状

Maritime 是兼容目标（可选/演示部署），不是主部署：当前 plan 不卖
always-on，闲置会睡眠，Discord 网关常驻靠本地主部署解决，睡眠不构成
主部署阻塞。清单逐项现状：

| 项 | 现状 |
|---|---|
| 仓库根多阶段 Dockerfile，Node >= 22.12 | ✅ `node:22-bookworm-slim` 三阶段 |
| ca-certificates | ✅ builder/prod-deps/runtime 均装 |
| better-sqlite3 镜像内编译 | ✅ prod-deps 阶段 `node-gyp rebuild --force_build=1`（v13 自带 prebuilds，普通 install 不会编译，见 Dockerfile 注释） |
| CMD exec 形式、禁 shell 字符串 | ✅ `CMD ["node", "app.js"]`，入口脚本 `exec "$@"` 转发信号 |
| 启动写 `127.0.0.1 localhost` 到 `/etc/hosts` | ✅ 入口脚本，幂等、只读时跳过 |
| `.dockerignore` 防 db/.env/node_modules/.git 入镜像 | ✅ 见仓库根 `.dockerignore` |
| 监听 `0.0.0.0:$PORT` | ✅ 入口脚本映射 `$PORT` → admin host/port；非 loopback 需 `MOHO_ADMIN_ALLOW_NON_LOOPBACK=1`（入口脚本自动默认）。⚠️ trusted-proxy 语义（转发头信任、share-link cookie 与 dashboard session 关系）未做，当前是直绑 |
| 持久化只靠 `/data` | ⚠️ 入口脚本软链 `/app/data` → `/data/mohobot-data` + 首次种子化可用；真正的 `DATA_DIR` 拆分（APP_ROOT 只读、种子版本标记与升级合并）未做，见 §4 |
| `TMPDIR` 指 `/data` 下 | ✅ 默认 `/data/tmp`，不可写回退 `/tmp` |
| `HOME=/data` | 平台已设；镜像不覆盖 |
| `GET /health` 免鉴权 | ✅ 极简 `{status:"ok"}`、无副作用；带鉴权 readiness 为 `GET /readyz` |
| `POST /chat` BYO 契约 | ✅ 走正式 pipeline（记忆/插件不绕过）、自有 token + 限流、慢任务下轮交付，见 §3.1 |
| `GET /schedules` | ✅ future tasks 唤醒清单 + interval 任务形状；调度模式互斥开关见 §3.1 |
| 睡眠与 Discord 网关 | 按主部署决策接受：Maritime 上网关会随睡眠断开，唤醒重连/消息回补未做 |
| Secrets 走 env secrets | ✅ 应用本就只从环境读密钥；admin 主密钥可由 `MOHO_ADMIN_TOKEN` 预置 |
| setup 预置防抢注 | ⚠️ 可预置 `MOHO_ADMIN_TOKEN`；未预置时入口脚本警告，但不拒绝启动，public 部署前必须预置并保持 private + share link |
| 日志打 stdout/stderr | ✅ pino 输出到 stdout |
| 镜像体积 / 内存规格 | spike 已量镜像体积（见提交说明）；2GB 基础规格内存未实测 |

### 3.1 Maritime 契约端点（/health、/chat、/schedules、/readyz）

四个端点都在 admin 端口根路径（不在 `/api` 下），本地常驻部署同样可用，
不改变核心行为。实现：`src/admin/maritime.ts` + `src/admin/server.ts`
分发 + `BotRuntime.maritimeChat`。

| 端点 | 鉴权 | 行为 |
|---|---|---|
| `GET /health` | 免鉴权 | 极简 `200 {status:"ok"}`，无副作用（不写审计、不触发唤醒、不读状态），只证明进程 HTTP 在应答 |
| `GET /readyz` | token/loopback | 带鉴权 readiness：bot 运行/gateway/provider 摘要 + maritime 配置状态；无运行中 bot 时 503 |
| `POST /chat` | token/loopback + 限流 | 见下 |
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

## 4. 等 DATA_DIR 拆分的事项

当前 `rootDir` 同时是代码根与数据根（`data/` 在代码树内）。阶段 1.5 的
`DATA_DIR` 拆分（`APP_ROOT` 只读 + `DATA_DIR` 默认 `./data`、Maritime 设
`/data`）落地前，以下限制成立：

- 容器持久化靠入口脚本软链而非应用原生支持；应用根目录需可写（至少能建
  软链），只读根文件系统下会回退到镜像层内数据并打警告。
- 种子与可变状态混在 `data/`：升级合并靠人工，种子文件无版本标记。
- 任何写到 `data/` 之外的路径（若有）都不会持久化；新增持久化路径必须
  落在 `data/` 内，或等 `DATA_DIR` 拆分后统一走它。
