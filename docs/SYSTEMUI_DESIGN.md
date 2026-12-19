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
