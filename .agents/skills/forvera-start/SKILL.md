---
name: forvera-start
description: >-
  Project-specific local startup workflow for forvera: start backend (server
  on port 3000), SPA frontend (app on port 10000), and SSR frontend (app-ssr
  on port 10001) as background daemons. Activate whenever the user asks to
  启动本地前后端, 启动项目, start local dev servers, or run dev.
---

# Forvera 本地启动流程（Server + SPA + SSR）

## 1. 启动前检查
1. 确认 `app-ssr/node_modules` 是否存在；若缺失则先在 `app-ssr` 目录安装依赖（需 `BypassSandbox: true`）：
   ```bash
   cd app-ssr && npm install
   ```
2. 若需要避免端口冲突，可先通过 `manage_task`（`list`）确认当前对话是否已有运行中的旧服务。

## 2. 并行拉起三个开发服务
所有开发服务均使用 `run_command` 的 `IsDaemon: true`、`BypassSandbox: true`（沙箱内禁止绑定端口、连接本地 MongoDB `127.0.0.1:27017` 及 `esbuild` 向上探测目录）：

1. **后端（`server` · 端口 `3000`）**：
   - 命令：`cd server && npm run start:dev`
   - `WaitMsBeforeAsync`: `6000`
   - 就绪标志：`[bootstrap] API listening on http://0.0.0.0:3000`
2. **SPA 前端（`app` · 端口 `10000`）**：
   - 命令：`cd app && npm run dev`
   - `WaitMsBeforeAsync`: `3000`
   - 说明：Vite 会同时代理 `/api`、`/resource` 到 `3000`，以及 `/`、`/postList`、`/post/`、`/_next` 到 `10001`。
3. **SSR 前端（`app-ssr` · 端口 `10001`）**：
   - 命令：`cd app-ssr && npm run dev`
   - `WaitMsBeforeAsync`: `5000`
   - 就绪标志：`Ready`（监听 `0.0.0.0:10001`）

## 3. 汇报状态
确认三个任务均为 `RUNNING` 且无启动报错后，向用户汇报本地访问地址：
- **SPA 前端（`app`）**：`http://localhost:10000/`
- **SSR 前端（`app-ssr`）**：`http://localhost:10001/`
- **后端（`server`）**：`http://0.0.0.0:3000`
