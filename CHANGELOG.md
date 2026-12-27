# Changelog

## 0.1.2 — 2026-12-27

- 支持 DSH 0.4.0-rc.1：`engines.dsh` 与 `dsh.compatibility.dsh` 放宽为 `>=0.2.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`。本插件用到的 `agents.list()`、`agent.followup()`、`tools/pre-execute`、`ctx.tools.register`、`session/event` 在 0.4.0-rc.1 上无需改代码即可用。
- 0.4.0-rc.1 实测：标题栏电源菜单的「重启 DSH」成功；`dsh_restart` 的 turn/end 后自动重启 + `resume` 续接成功（`restart-plus.log` 记录 `tool: restart scheduled after turn` → `turn/end observed` → `resume: followup sent`）。注意：该路径下旧窗口可能弹一次 host 异常退出的错误对话框（此时新宿主已启动并完成续接），关闭弹框后手动打开 DSH 即可；详见 README「限制与说明」。
- 文档：更新兼容版本要求与 0.4 实测说明。

## 0.1.1 — 2026-12-17

首个公开版本。

- **标题栏电源菜单**：Windows 标题栏带内、最小化左边的电源按钮（46×40 命中区，DSH 主题 token），菜单：刷新页面 / 关闭 DSH / 重启 DSH。非 Windows 环境回退到会话头部角落/浮动入口。
- **模型工具 `dsh_restart(reason, resume?)`**：调用前经 `tools/pre-execute` 返回 `ask` 走 DSH 原生审批；审批通过后只登记，等本轮 `turn/end` 后 1.2 秒才重启；可选 `resume` 在重启后由 `agent.followup` 发出（`source: plugin:dsh-restart-plus`），触发新回合。
- **优雅重启 helper**：`WM_ENDSESSION + WM_CLOSE` → 等 shell 退出 → 等端口释放 → 原命令原参数 relaunch → 等新窗口就绪（窗口等待超时 20s → 60s，避免冷启动慢导致无谓重试）。
- 审批卡片本地化键修正：`zh` / `zh-cn`（小写）替代 `zh-CN`。
- 文档与四张展示截图（按钮 → 审批卡片 → 工具调用 → 续接消息）。

基于 [xichen-62/dsh-power-menu](https://github.com/xichen-62/dsh-power-menu)（MIT）的 v0.1.24 改造。
