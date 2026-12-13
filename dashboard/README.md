# MohoBot Dashboard（AstrBot 前端移植）

`dashboard/` 是移植自 AstrBot 的 Vue 3 + Vuetify 管理面板（来源与许可见
[`NOTICE`](NOTICE)，AGPL-3.0），后端对接 MohoBot 的 Admin API
（旧 `/api/*` + AstrBot 形状的 `/api/v1/*`），不是 AstrBot 的 Python 后端。
parity 现状见 [`../docs/ASTRBOT_PARITY.md`](../docs/ASTRBOT_PARITY.md)。

## 本地开发

在项目根目录（npm workspace，Node ≥ 22.12）先启动后端，再启动前端 dev server：

```bash
# 终端 1：后端（管理服务默认 127.0.0.1:3210）
npm install
npm run dev        # 或 npm start（需先 npm run build）

# 终端 2：前端
npm run dashboard:dev
```

dev server 在 `http://127.0.0.1:5174`，`/api` 代理到 `http://127.0.0.1:3210`
（见 `vite.config.ts` 的 `server.proxy`，含 ws）。后端地址不同时改那里。

## 构建、测试与 API 客户端

```bash
npm run dashboard:build       # vue-tsc 类型检查 + vite build，产物输出到 ../webui/
npm run dashboard:typecheck   # 只做 vue-tsc --noEmit
npm run dashboard:test        # node --test tests/*.test.mjs
```

生产构建的 `webui/` 由后端 AdminServer 在 `/` 静态托管（`/dashboard/` 为别名）。
根目录 `npm run build` 会同时构建后端 `dist/` 与本前端。

API 客户端有两份生成代码：

- `src/api/generated/moho/`：由 `../docs/openapi.yaml` 生成，
  在本目录跑 `npm run generate:api` 重新生成（后端路由/OpenAPI 变化后）。
- `src/api/generated/openapi-v1/`：AstrBot `/api/v1` 形状的生成 client，
  是 parity 的参考面（334 操作 / 249 路径），不要手改；
  来源 AstrBot 版本未记录（未 pin），见 `../docs/ASTRBOT_PARITY.md`。
  2026-12-13 曾以真 AstrBot 4.28.0-beta.1 的 openapi 为参照系做差集审计
  （审计时覆盖 300/308，参照系独有 8 已补齐登记、client 独有 34）；
  4.28 是参照实例快照，不是移植基线，见 `../docs/ASTRBOT_PARITY.md`。
  后端注册表 430 条（real 410 / degraded 20 / unsupported 0，
  2026-12-13 4.28 对照批实测）。

## 发布更新入口

WebUI 顶部的更新入口会打开更新对话框，通过后端 API 获取版本信息。
`VITE_ASTRBOT_RELEASE_BASE_URL` 当前没有被前端代码读取，设置此变量不会改变更新入口。
MohoBot 不实现 AstrBot 的联网自更新流：`/api/v1/updates/check`、
`releases`、`progress` 为 real（本地版本/git 检查），`core`/`dashboard`
自更新为 degraded，走宿主机更新流（见根 README「生产更新」）。
