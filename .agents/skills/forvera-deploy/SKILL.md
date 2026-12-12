---
name: forvera-deploy
description: >-
  Project-specific release workflow for forvera: verify changes, bump the
  4.2.x versioned commit message, commit, push to origin/master, and run
  node ./deploy.js to deploy to https://eason-s.life. Activate whenever the
  user asks to 发布, 部署, deploy, or commit/push/deploy.
---

# Forvera 发布流程（Commit → Push → Deploy）

## 1. 发布前检查
1. 运行 `git status` 和 `git log -n 3 --oneline` 查看当前改动与最新版本号。
2. 清理或排除不应提交的构建产物（如 `app-ssr/tsconfig.tsbuildinfo`），严禁提交 `.env`。
3. 针对本次改动涉及的模块确认本地验证已通过：
   - 修改了 `app/` 或 `shared/`：`cd app && npm run build`
   - 修改了 `server/`：`cd server && npm run build`
   - 修改了 `app-ssr/`：`cd app-ssr && npx tsc --noEmit`

## 2. 版本号提交与推送（需 `BypassSandbox: true`）
1. 沿用仓库 `X.Y.Z <中文摘要>` 格式（取最新提交版本号的最后一位 `+1`，例如 `4.2.33` → `4.2.34`）。
2. 仅暂存相关源码文件并提交推送：
   ```bash
   rm -f app-ssr/tsconfig.tsbuildinfo
   git add <修改的文件列表>
   git commit -m "<新版本号> <简洁中文摘要>"
   git push origin master
   ```

## 3. 远程部署（需 `BypassSandbox: true`，`NotificationTimeoutSeconds: 180`）
1. 在仓库根目录执行：
   ```bash
   node ./deploy.js
   ```
2. `deploy.js` 会自动通过 SSH 登录远端更新 `master`、构建 `server`/`app`/`app-ssr`、重启 `3000`/`10000`/`10001` 服务并重载 Caddy。
3. 确认输出 `Deployment complete` 后，向用户汇报提交号、构建与健康检查结果及线上地址 `https://eason-s.life`。
