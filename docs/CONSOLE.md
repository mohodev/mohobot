# MohoBot 控制台状态与交付范围

最后核对：2026-12-12（终刷，基线 `8bfaeb9`；注册表 363 条 = real 319 / degraded 43 / unsupported 1、棘轮 44，见 ASTRBOT_PARITY.md）。

## 当前入口

MohoBot 只有一套管理界面：**移植自 AstrBot 的 Vue 3 + Vuetify Dashboard**
（`dashboard/`，来源与 AGPL-3.0 许可见 `dashboard/NOTICE`），取代了旧的
React 控制中心与原生经典控制台（均为历史，已退场）。

- 构建：根目录 `npm run build`（或 `npm run dashboard:build`）输出到
  `webui/`（生成产物，已 gitignore），由 AdminServer 在 `/` 静态托管，
  `/dashboard/` 为别名。
- 开发：`npm run dashboard:dev`（Vite 127.0.0.1:5174，`/api` 代理到后端 3210）。
- 管理 API 由 `src/admin/server.ts` 提供，默认绑定 `127.0.0.1:3210`。
  后端权限事实源为 `src/admin/route-policy.ts`（旧 `/api/*` 手写策略 +
  从 v1 注册表派生的策略）与 `src/admin/rbac.ts`；前端隐藏菜单/按钮只是 UX，
  不能替代服务端授权。

## API 面

- AstrBot 基础页面走 `/api/v1/*`（生成 client
  `dashboard/src/api/generated/openapi-v1/`，334 操作 / 249 路径；
  统一 envelope、degraded 降级与棘轮见 [`ADMIN_API.md`](ADMIN_API.md)）。
- MohoBot 专属页（`dashboard/src/views/moho/`，并入 Persona/Data/Settings
  等 AstrBot 入口）走 `/api/v1/moho/*` 专属域；旧 `/api/*` 101 操作已
  退役，dashboard 仅剩 confirmation 发行与 ops/chat-log 两个 deprecated
  调用，见 [`OLD_API_RETIREMENT.md`](OLD_API_RETIREMENT.md)。
- 前端请求层在 `dashboard/src/api/`（`http.ts` 拦截器含 v1 confirmation
  自动 nonce、`moho-v1.ts` 专属域客户端、`moho.ts` 保留旧面显式两步确认、
  `v1.ts` v1 封装）。
  契约由 `src/admin/webui-contract.test.ts` 与
  `src/admin/v1/v1-contract.test.ts` 守护。

导航分组、专属页归属、各域 real/degraded 清单与接线状态以
[`ASTRBOT_PARITY.md`](ASTRBOT_PARITY.md) 为准，本文不再维护逐页接口表
（旧表已随旧 React 控制台退场而失效——历史语境）。
