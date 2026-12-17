# Changelog

## 0.1.1 — 2026-12-17

首个公开版本。

- **标题栏电源菜单**：Windows 标题栏带内、最小化左边的电源按钮（46×40 命中区，DSH 主题 token），菜单：刷新页面 / 关闭 DSH / 重启 DSH。非 Windows 环境回退到会话头部角落/浮动入口。
- **模型工具 `dsh_restart(reason, resume?)`**：调用前经 `tools/pre-execute` 返回 `ask` 走 DSH 原生审批；审批通过后只登记，等本轮 `turn/end` 后 1.2 秒才重启；可选 `resume` 在重启后由 `agent.followup` 发出（`source: plugin:dsh-restart-plus`），触发新回合。
- **优雅重启 helper**：`WM_ENDSESSION + WM_CLOSE` → 等 shell 退出 → 等端口释放 → 原命令原参数 relaunch → 等新窗口就绪（窗口等待超时 20s → 60s，避免冷启动慢导致无谓重试）。
- 审批卡片本地化键修正：`zh` / `zh-cn`（小写）替代 `zh-CN`。
- 文档与四张展示截图（按钮 → 审批卡片 → 工具调用 → 续接消息）。

基于 [xichen-62/dsh-power-menu](https://github.com/xichen-62/dsh-power-menu)（MIT）的 v0.1.24 改造。
