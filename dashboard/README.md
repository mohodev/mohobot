# moa dashboard（自研前端）

moa 的自研 dashboard：Vue 3 + vue-router + pinia + Vite，UI 层全部自研
（无 Vuetify / MDI / sass / 外链字体），视觉参数来自 AOSP SystemUI
（状态栏 / QS 磁贴 / 通知卡 / Material You 动态取色），设计说明见
`docs/SYSTEMUI_DESIGN.md`。后端 API 不动，功能面与旧版逐项对齐。
2026-12-19 切换完成：旧 AstrBot 移植版 dashboard 已删除，本目录是
唯一前端，构建产物输出 `../webui`，由后端托管。

## 命令

```bash
npm run dashboard:dev        # vite dev，127.0.0.1:5174，/api 代理到 127.0.0.1:3210
npm run dashboard:typecheck  # vue-tsc
npm run dashboard:build      # typecheck + build -> ../webui
npm run dashboard:test       # node --test tests/*.test.mjs
```

包管理：与仓库根一致的 **npm workspace**（根 `package.json` workspaces
只含 `dashboard`，单一根 `package-lock.json`，不要引入 pnpm）。
依赖：vue / vue-router / pinia / axios / @material/material-color-utilities
（Material You 生成器）/ marked + highlight.js + dompurify（Chat markdown）
/ qrcode（TOTP 绑定二维码，本地渲染）+ 构建工具。新增依赖需说明理由。

## 目录

```
dashboard/
  index.html  vite.config.ts  tsconfig.json
  src/
    main.ts  App.vue  brand.ts        # 入口 / 品牌与版本格式化
    design/
      tokens.css                      # --moa-* 变量单一来源（见下）
      palette.ts                      # 种子色 -> tonal 角色生成 + 存储
    ui/                               # 自研组件库（清单见 ui/README.md）
    api/
      http.ts                         # session Bearer + confirmation nonce + 401（平移，契约不变）
      v1.ts                           # /api/v1 手写客户端（无 generated client，v1Call 直调）
      moho-v1.ts  moho.ts             # moa 专属域 / legacy 兼容面（平移）
      mohoV1Adapters.mjs              # 形状适配（纯函数，node 可测）
    stores/
      auth.ts                         # 登录/setup/TOTP/master token（平移）
      appearance.ts                   # 主题模式 浅/深/系统 + 种子色
      shell.ts                        # 侧栏偏好 / 版本 / 插件页条目
      toast.ts  confirm.ts            # 通知队列 / 确认框（Promise）
    router/
      routeTable.mjs                  # 纯数据路由表（与旧版逐项对齐，含重定向/404）
      index.ts                        # 路由构建 + 鉴权/setup/master-token 守卫
    layouts/
      AppShell.vue  AppBar.vue  Sidebar.vue  BlankLayout.vue  navItems.ts
    views/                            # 全部真实页面（欢迎/机器人/提供商/插件/
                                      # 配置/知识库/人格/数据/Chat/设置/moa 专属…）
      LoginPage.vue  SetupPage.vue  NotFoundPage.vue  AuthCard.vue
    i18n/
      index.ts                        # 自研轻量 i18n（无 vue-i18n）
      locales/{zh-CN,en-US,ru-RU,ja-JP}.ts
    utils/
      authFlow.mjs  sha256.mjs        # 纯逻辑（平移，node 可测）+ .d.mts
      clipboard.ts
  tests/                              # palette / i18n / routes / http 契约
```

## 设计系统要点

- **tokens.css 是唯一视觉参数来源**：组件只引用 `--moa-*` 变量，
  不写死 hex / 圆角 / 时长。数值全部源自 SYSTEMUI_PARAMS.md
  （1dp = 1px）：顶栏 56px（taskbar_frame_height）、QS 磁贴 80px 高 /
  28px 圆角 / 8px 间距、通知卡 28px 圆角（贴合角 4px）、圆角阶梯
  4/8/12/16/20/28/32/full、4px 间距网格、M3 字体阶梯（正文 14px 起）、
  动效曲线 standard (0.2,0,0,1) / emphasized-decelerate (0.05,0.7,0.1,1)
  等 + 时长阶梯 short4=200 / medium2=300 / long2=500ms。
- **颜色角色** `--moa-color-*` 由 palette.ts 按种子色 tonalSpot 生成
  （默认种子 `#6750A4`，静态默认值与生成器输出一致，JS 未跑也有主题）。
  用户可在账户菜单改种子色，存 `localStorage: moa-seed-color`
  （迁移读旧 `themePrimary`）。success/warning 是 M3 无此角色的固定
  语义色，不随种子变。层级靠 surface-container 五档色面，基本不用阴影。
- **主题模式** 浅 / 深 / 系统，存 `moa-theme-mode`（同步写旧
  `themeMode` 兼容键）。
  深浅只换 `<html data-moa-theme>` + 变量集，组件不写深浅分支色。
- **全尺寸自适应**：M3 window size classes 三档（compact <600 /
  medium 600–839 / expanded ≥840，large 1200 / extra-large 1600
  只调密度），断点 token 在 tokens.css（`--moa-breakpoint-*`，
  `@media` 里写字面值）；目标导航形态为手机底栏+列表钻取 /
  平板 navigation rail / Pad 双栏，边距 16→24、靶区 ≥48px、
  转场/ripple 参数与出处见 `docs/SYSTEMUI_DESIGN.md`「全尺寸
  自适应」章节（目标规格措辞，不虚报已实现项）。`index.html`
  viewport 带 `viewport-fit=cover`（组件用 `env(safe-area-inset-*)`
  避让）、不禁用缩放，`theme-color` 浅/深双 meta 与默认种子
  surface 一致；无 PWA manifest。断点与 meta 由
  `tests/responsive.test.mjs` 静态锁定。
- **字体** 系统栈：`Roboto, "Noto Sans SC", "PingFang SC", system-ui…`，
  不外链 Google Fonts（大陆可达性）。图标是 Material Symbols Rounded
  （Google，Apache-2.0）path 数据内联在 `ui/icons.ts`，无图标字体；
  默认 FILL 0，active/selected 面（QS 磁贴开、导航选中、Tab 选中）
  用 FILL 1，与 SystemUI 开态磁贴填充图标一致。知识库/聊天项目的
  emoji 字段显示时经 `ui/entityIcon.ts` 映射为同套图标。

## i18n 规范（页面包遵循）

- Key 形如 `<domain>.<camelCaseKey>` 或 `<domain>.<group>.<camelCaseKey>`。
  地基域：`common / nav / shell / auth / notFound`；页面新增
  自己的一级域（`welcome / platforms / providers / extension / config /
  knowledgeBase / persona / data / chat / settings / moho …`），不要把
  页面文案塞进 `common`。
- **四语言齐全**：zh-CN / en-US / ru-RU / ja-JP 每个 key 都要有，
  `tests/i18n.test.mjs` 校验 key 集合一致且非空。先写 zh-CN，
  其余语言同批补齐，不要留英文占位混在其它语言里。
- 插值用 `{name}` 占位：`t('common.confirmPrompt', { phrase })`。暂无复数规则，
  需要时先扩 `i18n/index.ts` 并补测试，不要在页面里拼字符串。
- 用法：`const { t, locale, setLocale } = useI18n()`（`@/i18n`）。
  语言存 `moa-locale`（迁移读 + 同步写旧 `astrbot-locale` 兼容键，
  http.ts 的 Accept-Language 与之对齐）。
- 文案自写（旧 AstrBot 文案已随旧 dashboard 删除）。

## 隐形契约（重写不得弱化，FRONTEND_INVENTORY §2.6）

1. session token 存 sessionStorage `moho-admin-session`（+ `moho-admin-user`），
   Bearer 头只发同源；401 清 session 跳登录，auth 挑战端点除外。
2. confirmation nonce：v1 写请求 409 后 `POST /api/confirmations` 拿
   nonce 带 `x-admin-confirmation` 重试，路由级正/负缓存，上传类
   摘要预拿——`api/http.ts` 整套平移，`tests/httpConfirmation.test.mjs`
   + `httpAuth.test.mjs` 锁行为。人工确认流程在 `api/moho.ts` 的
   `confirmed()`（输入本地化确认词），不要与自动补齐混淆。
3. 插件桥协议名保留兼容（`astrbot-plugin-page` / `window.AstrBotPluginView`
   / `--astrbot-color-*`），并提供 moa 双名（`moa-plugin-page` /
   `window.MoaPluginView` / `--moa-color-*`）；本目录现存的 `astrbot`
   字样只有兼容值（locale 旧 key、备份导入兼容、后端兼容字段等），
   都带注释。
4. 本地偏好 key：侧栏 `sidebar_collapsed_groups / sidebar_pinned_items /
   sidebar_group_by_plugin`、`data_last_tab` 沿用旧名；新 key 用
   `moa-*` 前缀并迁移读旧值。
5. 路由兼容：旧路径重定向表与 hash 页签（#system-config / #access /
   /extension#mcp 等）全保留，`tests/routes.test.mjs` 锁覆盖。
6. 诚实 degraded：市场不兼容、子代理无执行器、重启/更新 opt-in 等
   文案与状态是产品要求，页面包不得美化成假功能。
