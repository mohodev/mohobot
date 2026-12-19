# moa 控制台状态与交付范围

最后核对：2026-12-19（自研 dashboard 切换；注册表 430 条 = real 410 / degraded 20，历史对照见 ASTRBOT_PARITY.md）。

## 当前入口

moa 只有一套管理界面：**自研 Vue 3 Dashboard**（`dashboard/`，UI 组件/
图标/i18n 自研，视觉参数学 AOSP SystemUI，见
[`SYSTEMUI_DESIGN.md`](SYSTEMUI_DESIGN.md)）。旧 AstrBot 移植版
（2026-11-22 至 2026-12-19）与更早的 React 控制中心均为历史，已删除。

- 构建：根目录 `npm run build`（或 `npm run dashboard:build`）输出到
  `webui/`（生成产物，已 gitignore），由 AdminServer 在 `/` 静态托管，
  `/dashboard/` 为别名。
- 开发：`npm run dashboard:dev`（Vite 127.0.0.1:5174，`/api` 代理到后端 3210）。
- 管理 API 由 `src/admin/server.ts` 提供，默认绑定 `127.0.0.1:3210`。
  后端权限事实源为 `src/admin/route-policy.ts`（旧 `/api/*` 手写策略 +
  从 v1 注册表派生的策略）与 `src/admin/rbac.ts`；前端隐藏菜单/按钮只是 UX，
  不能替代服务端授权。

## API 面

- 基础页面走 `/api/v1/*`（手写 client `dashboard/src/api/v1.ts`；
  操作面清单冻结在 `src/admin/v1/sdk-routes.json`，334 操作 / 249 路径；
  统一 envelope、degraded 降级与棘轮见 [`ADMIN_API.md`](ADMIN_API.md)）。
- moa 专属页（`dashboard/src/views/moho/` 等）走 `/api/v1/moho/*`
  专属域；旧 `/api/*` 操作已
  退役，dashboard 仅剩 confirmation 发行与 ops/chat-log 两个 deprecated
  调用，见 [`OLD_API_RETIREMENT.md`](OLD_API_RETIREMENT.md)。
- 前端请求层在 `dashboard/src/api/`（`http.ts` 拦截器含 v1 confirmation
  自动 nonce、`moho-v1.ts` 专属域客户端、`moho.ts` 保留旧面显式两步确认、
  `v1.ts` v1 封装）。
  契约由 `src/admin/webui-contract.test.ts` 与
  `src/admin/v1/v1-contract.test.ts` 守护。

各域 real/degraded 清单以注册表与
[`ADMIN_API.md`](ADMIN_API.md) 为准；[`ASTRBOT_PARITY.md`](ASTRBOT_PARITY.md)
是 2026-12-13 对照批的历史记录，moa 不再跟踪 AstrBot 后续版本。
