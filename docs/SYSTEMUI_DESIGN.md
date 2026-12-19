# moa dashboard 设计说明（AOSP SystemUI 参数）

moa 的管理控制台（`dashboard/`）是自研前端：Vue 3 + vue-router + pinia +
Vite，UI 组件、图标、i18n 全部自研（无 Vuetify / MDI / sass / 外链字体）。
视觉语言学 AOSP SystemUI：状态栏、QS 快捷设置磁贴、通知卡、Material You
动态取色。本文记录参数来源与落地映射；数值源自 AOSP
`platform/frameworks/base`（master，2026-12-19 调研）与 Material 3 规范，
`1dp = 1px` 直接换算（CSS px 为逻辑像素），桌面端不整体放大。

## 参数要点（AOSP 出处）

| 面 | 参数 | AOSP 常量 / 出处 |
|---|---|---|
| 状态栏 | 高 24dp、图标绘制 15dp、时钟 14sp、左右 padding 4dp、透明靠 scrim | `status_bar_height_default`、`status_bar_icon_drawing_size`、`status_bar_clock_size`（core/SystemUI dimens） |
| 顶栏参考 | 导航栏 48dp / taskbar 56dp | `navigation_bar_height` / `taskbar_frame_height`（core dimens） |
| QS 磁贴 | 高 80dp、圆角 28dp、间距 8dp、2 列、图标 20dp、标签 14sp、内 padding 12/16dp | `qs_tile_height`、`qs_corner_radius`、`qs_tile_margin_*`、`quick_settings_num_columns`、`qs_icon_size`、`qs_tile_text_size`（SystemUI dimens/config） |
| QS 开/关态 | 开 = `colorAccentPrimary` 底 + on-accent 字；关 = `offStateColor` 中性容器 + on-surface；不可用套 alpha；颜色插值过渡 | `QSTileViewImpl.kt`（主题 attr，无固定 hex，运行时 Monet 生成） |
| 通知卡 | 圆角 28dp、贴合内侧角 4dp、边距 16dp、标题/正文 14sp、次级 12sp、无投影靠色面、heads-up 距顶 8dp 入场上移 32dp | `notification_corner_radius(_small)`、`notification_side_paddings`、`notification_title/text/subtext_size`、`notification_shadow_radius=0`、`heads_up_*` |
| 圆角阶梯 | 4 / 8 / 12 / 16 / 20 / 28 / 32 / full（M3 shape scale；28 = extra-large，QS 与通知卡同档） | m3.material.io shape；SystemUI dimens |
| Material You | 种子色 → 5 色板（accent1 chroma 48 / accent2 16 / accent3 32 且 hue+60 / neutral1 4 / neutral2 8）× 13 色阶；角色按固定 tone 配对（primary P40/P80 等）；surface-container 五档色面代替投影 | AOSP Monet `ColorScheme.kt`；source.android.com Material You；M3 color roles |
| 模糊/scrim | shade 模糊最大 60dp、窗口模糊 max 23px、承载文字 scrim alpha ≥0.6、全屏遮罩约 50–60% 黑 | `max_shade_window_blur_radius`、`max_window_blur_radius`、`ScrimController`（GAR/BUSY alpha） |
| 动效 | STANDARD `cubic-bezier(0.2,0,0,1)`、EMPHASIZED_DECELERATE `(0.05,0.7,0.1,1)`、EMPHASIZED_ACCELERATE `(0.3,0,0.8,0.15)`；时长 short 50–200 / medium 250–400 / long 450–600ms | SystemUI `Interpolators.java`；M3 motion duration tokens |
| 字体 | Roboto + CJK 回退；正文 body-medium 14/20、标题 title-large 22/28、次级 12/16 | M3 type scale |

查不到固定值的项（不编数字）：`offStateColor`/`colorAccentPrimary` 的具体
hex（主题运行时生成）、QS 颜色动画独立时长常量、通知滑动/shade 展开的
固定时长（手势+物理动画）。落地时按角色映射与 M3 时长阶梯取值。

## 落到 dashboard 的映射

- **顶栏**（状态栏语言放大到桌面）：高 56px、左右 padding 16px、图标
  20–24px、半透明 surface + `backdrop-filter: blur(20px)`，右侧状态/
  操作图标簇紧凑排列。
- **侧栏导航 / 快捷入口**（QS 磁贴语言）：快捷卡 80px 高、28px 圆角、
  8px gap、图标 20px、标签 14px；开态 primary 实心、关态
  surface-container-high、禁用套 alpha，200ms 颜色过渡。导航选中态
  secondary-container pill。
- **Toast / 消息卡**（通知卡语言）：28px 圆角、16px padding、标题/正文
  14px、次级 12px、无投影；从顶部 translateY(-32px) 入场约 300ms；
  分组贴合时内侧角 4px。数据密集区（表格/输入）降到 12/8px 圆角。
- **颜色**：种子色（默认 `#6750A4`，可在账户菜单改）经
  `@material/material-color-utilities` tonalSpot 生成整套浅/深角色，
  映射为 `--moa-color-*` CSS 变量；层级靠 surface-container 五档，
  组件不写死 hex、不写深浅分支色。
- **单一参数来源**：`dashboard/src/design/tokens.css` 的 `--moa-*`
  变量（颜色/圆角/间距/字体/动效）；组件只引用变量。详见
  `dashboard/README.md` 与 `dashboard/src/ui/README.md`。
- **CSP**：样式走文件、字体系统栈、无外链资源，后端 CSP 已收紧为
  `style-src-elem 'self'`（仅动态 style 属性保留
  `style-src-attr 'unsafe-inline'`），无 Vuetify 时代的黑块问题。

## 与旧前端的关系

旧控制台移植自 AstrBot dashboard（AGPL-3.0），已于 2026-12-19 整体
删除；新前端功能面与旧版逐项对齐（路由/重定向/API 调用/诚实 degraded
文案不变），后端 `/api/v1` 形状保留。保留的 AstrBot 兼容面只有作者面
契约：插件桥双名（`astrbot-plugin-page` + `moa-plugin-page`、
`window.AstrBotPluginView` + `window.MoaPluginView`、
`--astrbot-color-*` + `--moa-color-*`）、AstrBot 备份部分导入、插件
manifest 的 `astrbot_version` 字段、本地偏好旧 key 的迁移读。来源与
许可说明见根 `README.md`「来源与许可」；历史对照记录见
`docs/ASTRBOT_PARITY.md`（历史文档，不再更新 parity）。

## 全尺寸自适应（目标规格）

本节是 dashboard 全尺寸（手机 / 平板 / Pad / 桌面）自适应的**目标
规格**：断点与参数以 Material 3 window size classes 为准绳，导航
形态对齐 M3 navigation 指南与 AOSP Settings 的双栏做法。写「目标」
是因为各档形态分包落地中——本节数值是验收对照表，不代表每一项
都已在当前构建中实现；已落地的部分以 `tokens.css` 的断点 token 与
各组件 `@media` 为准，静态断言见 `dashboard/tests/responsive.test.mjs`。

### 三档定义（M3 window size classes）

以**窗口宽度**（CSS px = dp）分档，不以设备型号分档；折叠屏展开、
分屏、桌面窗口拖窄都按当前宽度重新归档。

| 档 | 宽度 | 典型形态 | token |
|---|---|---|---|
| compact | <600 | 手机竖屏、窄分屏 | （默认档，无 token） |
| medium | 600–839 | 小平板竖屏、手机横屏、折叠屏展开 | `--moa-breakpoint-medium: 600px` |
| expanded | ≥840 | 平板/Pad 横屏、桌面 | `--moa-breakpoint-expanded: 840px` |

expanded 之上 M3 还有 large 1200–1599 / extra-large ≥1600 两档
（`--moa-breakpoint-large/xlarge`），只作密度与内容上限微调，不换
导航形态。出处：m3.material.io/foundations/layout/breakpoints
（compact <600 / medium 600–839 / expanded 840–1199 / large
1200–1599 / extra-large ≥1600）。AOSP 侧对应限定符是 `sw600dp`
（Settings 双栏 `config_activity_embed_split_min_sw_dp=600`），与
medium 起点一致。

### 各档导航形态（目标）

| 档 | 主导航 | 内容结构 | 说明 |
|---|---|---|---|
| compact | 底部导航栏（navigation bar），高 80dp、选中 pill 56×32dp、图标 24dp + 标签 12sp | 单栏；列表 → 详情钻取（push 转场，返回回到列表位置）；次级入口收进底栏「更多」或顶栏溢出 | M3：compact 用 navigation bar；底栏须叠加 `env(safe-area-inset-bottom)` 避让手势条 |
| medium | 导航轨（navigation rail），宽 80dp（M3E 可至 96dp）、图标 24dp + 标签 12sp、选中 pill 56×32dp | 单栏为主，宽裕时列表可双列卡片；详情仍钻取或以 sheet 呈现 | M3：medium 用 navigation rail；rail 贴起始侧，横屏刘海侧叠加 `env(safe-area-inset-left)` |
| expanded | 双栏：左导航/列表栏 + 右详情栏（list-detail）；左栏宽按窗宽比例生长并封顶，右栏内容封顶居中 | 列表与详情同屏，选中即换详情、不整页跳转；栏间 24dp spacer 或 1px outline-variant 分割线 | AOSP Settings Activity Embedding：`config_activity_embed_split_ratio=0.3636`、`split_min_cur_dp=720`、左栏完整布局最小宽 380dp；M3 expanded 固定栏默认 360dp |

导航项数量目标：底栏/rail 只放 3–5 个一级入口（M3 navigation bar
上限 5），其余进「更多」；expanded 双栏左栏可承载完整导航树。
档位切换时保持当前路由与滚动位置，不因 resize 丢状态。

### 边距 / 列数 / 靶区 / 转场 / ripple 参数表（目标）

| 参数 | compact | medium | expanded | 出处 |
|---|---|---|---|---|
| 页边距 margin | 16dp | 24dp | 24dp | M3 breakpoints（`--moa-page-margin` 16→24） |
| 栏间距 spacer/gutter | 16dp | 24dp | 24dp | M3 breakpoints（`--moa-pane-gap`） |
| 布局列数（参考网格） | 4 | 8 | 12 | M3 layout grid；moa 卡片区为流式排布，列数只作密度参考、不强制对齐网格 |
| 触控靶区 | ≥48×48dp | ≥48×48dp | ≥48×48dp（鼠标档亦不缩小） | AOSP `min_clickable_item_size` 48dp；M3 触摸目标 48dp（`--moa-touch-target`）；图标可 20–24dp，命中区靠 padding 撑满 |
| 列表行高 | 单行 56 / 双行 72 / 三行 88dp | 同左 | 同左（导航项可升 56dp） | M3 lists（`--moa-list-item-height*`） |
| 字号 | 同一 type scale | 不放大 | 不放大 | M3/AOSP Settings：档位变边距/栏数/导航，不变字阶 |
| 钻取/页面转场 | push：新页自右侧滑入 + 旧页视差，medium2 300ms emphasized-decelerate `(0.05,0.7,0.1,1)`；返回反向 accelerate | 同左，或容器变换 | 详情栏内淡入/容器变换 300ms，不整页滑动 | M3 motion（duration medium2=300、emphasized 曲线）；SystemUI `Interpolators.java` |
| 底栏/rail 选中指示 | pill 56×32dp、secondary-container 底、200ms standard | 同左 | 左栏选中行 pill 全宽、200ms | M3 navigation bar/rail active indicator |
| ripple / 状态层 | pressed 状态层不透明度 0.10、hover 0.08、focus 0.10，色 = on-surface/primary 角色；ripple 自触点扩散、约 300ms 淡出 | 同左 | 同左（鼠标 hover 状态层同值） | M3 state layer 不透明度（`--moa-state-hover/focus/pressed`）；AOSP `RippleDrawable` 无公开固定时长/半径常量（查不到，目标值取 M3 时长阶梯 medium2，不编 AOSP 数字） |
| 安全区 | 顶栏/底栏/抽屉叠加 `env(safe-area-inset-*)`；`viewport-fit=cover` | 同左 | 桌面通常为 0，无副作用 | Web 平台规范（非 M3/AOSP）；`dashboard/index.html` viewport meta |
| 缩放无障碍 | 不禁用缩放（无 `user-scalable=no` / `maximum-scale`） | 同左 | 同左 | WCAG 1.4.4/1.4.10；浏览器默认双指缩放保留 |

触控补充目标：可点元素间距 ≥8dp 防误触；hover-only 的操作
（如行内删除按钮）在 `(hover: none)` 下必须常显或有等价入口；
`prefers-reduced-motion: reduce` 时转场/ripple 降为近零时长
（tokens.css 已有全局规则，目标是各档组件不绕开它）；
键盘焦点环 `:focus-visible` 2px primary + 2px offset 三档一致，
不因触控档移除。

### 视口与 chrome（已落地部分）

- `dashboard/index.html`：viewport 为
  `width=device-width, initial-scale=1.0, viewport-fit=cover`，
  无缩放禁用；`theme-color` 浅/深双 meta（默认种子 surface
  `#fdf7ff` / `#141218`，与 tokens.css 静态值一致），JS 启动后
  `palette.ts` 按当前种子色与主题覆写，静态 meta 只负责首帧与
  无 JS 时的 chrome 色。已知限制：运行时覆写只更新文档中第一个
  `theme-color` meta（无 media 匹配逻辑），当系统深浅与应用内
  主题不一致时，另一条带 media 的静态值可能胜出——属 src 侧
  后续修正项，本节只记录不虚报。
- 无 PWA manifest / service worker：当前不做可安装 PWA，
  `theme-color` 仅用于浏览器 chrome 着色；要做安装形态需另行
  决策（图标集、离线策略、后端托管路径），不在自适应改造内
  擅自引入。

## 加载动画（骨架屏 / 下拉刷新 / 启动屏 / 图片渐入）

- **骨架屏** `ui/Skeleton.vue`（list/cards/detail/text 四变体）：
  M3 与 Compose material3 均无官方 Skeleton 组件，模式源自
  Accompanist placeholder（已弃用，官方建议手写 shimmer）；
  moa 映射：底色 surface-variant、高光 surface-container-highest
  左→右扫过、1.4s 周期（Accompanist 默认 1000ms，放慢防密集
  列表频闪）、圆角走 shape scale token。reduced-motion 静止。
  接入真实加载路径：欢迎机器人表、机器人列表、提供商来源表、
  插件卡片网格、知识库列表、插件详情、Chat 会话历史；
  已有数据时刷新保留旧内容 + 线性 Progress，不闪骨架。
- **下拉刷新** `ui/PullToRefresh.vue`：AndroidX
  SwipeRefreshLayout（触发距离 64dp、40dp 指示盘）+ M3
  pull-to-refresh（指示器随下拉分数生长/旋转、过阈值吸附刷新态、
  emphasized-decelerate 收回）；moa 映射阈值 72px、阻尼 0.5、
  指示器为 M3 circular Progress（下拉中 determinate=分数，
  刷新中 indeterminate）置于 surface-container 圆盘。仅
  compact（<600px）粗指针且滚动在顶部时触发，桌面不触发。
  接入欢迎/机器人/提供商/插件/知识库五页真实 load。
- **启动屏** `dashboard/index.html` 内联 + `src/main.ts` 淡出：
  Android 12+ SplashScreen 映射——window 背景 surface 角色静态值
  （浅 #fdf7ff / 深 #141218）、品牌图标居中（Android 规格 240dp
  含遮罩，web 映射 96px 圆角盘）、入场 emphasized-decelerate
  400ms 缩放、首路由就绪后 300ms standard 淡出，2.5s 硬超时
  兜底不阻塞；CSS 内联 head 首帧生效不闪白。
- **图片渐入** `ui/FadeImage.vue`：surface-variant 占位块保盒
  防 CLS，加载完成 duration-medium2（300ms）standard 淡入；
  接入插件 logo（卡片/详情）与 Chat 消息图片，失败回退图标槽。


## 来源

- SystemUI dimens：https://android.googlesource.com/platform/frameworks/base/+/master/packages/SystemUI/res/values/dimens.xml
- Core dimens：https://android.googlesource.com/platform/frameworks/base/+/master/core/res/res/values/dimens.xml
- SystemUI config/colors：`packages/SystemUI/res/values/{config,colors}.xml`（同仓）
- QSTileViewImpl：`packages/SystemUI/src/com/android/systemui/qs/tileimpl/QSTileViewImpl.kt`
- Interpolators：`frameworks/libs/systemui/animationlib/src/com/android/app/animation/Interpolators.java`
- ScrimController / BlurUtils：`packages/SystemUI/src/com/android/systemui/statusbar/`
- Material You（Monet）：https://source.android.com/docs/core/display/material
- Window blurs：https://source.android.com/docs/core/display/window-blurs
- M3 shape / typography / motion：https://m3.material.io
- M3 breakpoints / window size classes：https://m3.material.io/foundations/layout/breakpoints
- M3 navigation bar / rail：https://m3.material.io/components/navigation-bar 、https://m3.material.io/components/navigation-rail
- AOSP Settings 双栏：`packages/apps/Settings` activityembedding 与 `res/values/config.xml`（`config_activity_embed_*`，同 frameworks/base 仓外）
