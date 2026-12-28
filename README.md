# dsh-restart-plus

**DeepSeek Harness 插件**：给 DSH 加上一条足够稳的重启链路——标题栏上的电源菜单、模型可调用的
`dsh_restart` 工具（原生审批 → 等本轮回复输出完 → 优雅重启 → 重启后自动发一条续接消息触发回复）。

Restart DeepSeek Harness properly: a power menu in the title bar, and an agent-facing `dsh_restart`
tool that asks for approval, waits until the current reply finishes, restarts gracefully, then sends
a continuation message that wakes the session up again.

> 本插件基于 [xichen-62/dsh-power-menu](https://github.com/xichen-62/dsh-power-menu)（MIT，v0.1.24）改造：
> 电源菜单的界面、广播与分离 helper（`lib/helper.cjs`）来自原作者；本仓库新增的是 `dsh_restart` 工具、
> 原生审批闸门、`turn/end` 之后才重启的时机、重启后的 `resume` 续接，以及把按钮移进 Windows 标题栏带。

<p align="center">
  <img src="docs/screenshots/01-power-menu.png" width="320" alt="标题栏上的电源按钮与菜单：刷新页面 / 关闭DSH / 重启DSH">
</p>

<p align="center"><sub>① 标题栏电源按钮（最小化左边）+ 菜单：刷新页面 / 关闭DSH / 重启DSH</sub></p>

<p align="center">
  <img src="docs/screenshots/02-approval-card.png" width="640" alt="调用 dsh_restart 时弹出的原生审批卡片">
</p>

<p align="center"><sub>② 模型调用 <code>dsh_restart</code> 时，DSH 原生审批卡片先弹出：用户点「允许一次」才放行</sub></p>

<p align="center">
  <img src="docs/screenshots/03-tool-call.png" width="640" alt="dsh_restart 工具调用卡片：reason 与可选的 resume">
</p>

<p align="center"><sub>③ 工具调用只做「登记」，不立刻重启；<code>resume</code> 是重启后要发的那条续接消息</sub></p>

<p align="center">
  <img src="docs/screenshots/04-resume-message.png" width="640" alt="重启后收到的执行请求：这条通知触发了本轮回复">
</p>

<p align="center"><sub>④ 重启完成、会话重新打开后，插件用 <code>agent.followup</code> 发出续接消息（「这条通知触发了本轮回复」）</sub></p>

## 特性

- **标题栏电源菜单**：按钮位于 Windows 窗口标题栏带内、原生最小化按钮左边（46×40 方形命中区，跟随 DSH 主题 token）。菜单三项：**刷新页面** / **关闭 DSH** / **重启 DSH**。
- **模型工具 `dsh_restart`**：`reason`（必填，展示在审批提示里）+ `resume`（可选，重启后自动发出的消息）。工具只登记，不立刻重启。
- **原生审批（提权）**：工具调用经 `tools/pre-execute` 返回 `ask`，走 DSH 自己的审批卡片；用户点允许才继续，没有可用审批器时 fail-closed。
- **输出完成后才重启**：登记后监听 `session/event` 的 `turn/end`，本轮回复全部输出完再等 1.2 秒，才交给 helper 优雅关停并重新拉起——不会把消息截成「中断」。
- **重启后自动续接**：`resume` 非空时，重启前写入 `resume.json`；新宿主启动后，插件先等宿主真正就绪——hook `process.send` 截获 host main() 发给 shell 的 `{type:"ready"}` IPC（实测 host 启动后约 4.5–5 秒到达），再在 `agents.list()` 找到本会话的 agent 后 `agent.followup(message)` 发一条 `source: plugin:dsh-restart-plus` 的用户消息，触发助手下一次回复。就绪后默认不再等待；需要缓冲时可设 `DSH_RESTART_PLUS_RESUME_READY_QUIET_MS`（0–120000，单位 ms，如 30000）。一次性（发出即删，15 分钟过期，最多等 3 分钟）。不是「扫描中断回合固定发继续」的自动续跑，续接内容由调用方现写。
- **优雅退出**：不是强杀。helper 向主窗口发 `WM_ENDSESSION + WM_CLOSE`，等 shell 自己走完退出链、host 退出、端口释放，再以原命令与原参数重新拉起；等新窗口出现（最多 60 秒）才报完成。
- **全程有日志**：`~/.dsh/dsh-restart-plus/restart-plus.log` 记录登记 / turn-end / 调度 / 续接（含 `resume: waiting for host ready`、`host ready signal seen (ipc-ready); quiet window …ms (uptime …)`、`resume: followup sent … (uptime …, waited …)` 等阶段）；每次重启的 `helper-restart-*.log` 记录退出链、端口释放、新进程窗口就绪。

## 安装

要求：**DeepSeek Harness 0.2.x–0.4.x 桌面版**（兼容声明 `>=0.2.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`；在 0.3.0-rc.2 / rc.3 与 0.4.0-rc.1 实测）、Node.js ≥ 20。Windows 已实测；其它平台继承自上游，未单独验证。

```bash
# 从 npm
dsh plugin --profile desktop add dsh-restart-plus@latest

# 从 GitHub
dsh plugin --profile desktop add github:Twelve212/dsh-restart-plus
```

装完**完全退出并重新打开** DeepSeek Harness（host 侧改动的插件都要重启；之后只改 `lib/client.js` 的话刷新页面即可）。

## 使用

### UI 按钮

标题栏右上角、最小化左边那个电源图标，点开：

| 菜单项 | 行为 |
|---|---|
| 刷新页面 | 刷新渲染进程（client 改动生效用） |
| 关闭 DSH | 优雅退出（`WM_ENDSESSION + WM_CLOSE`，不强杀） |
| 重启 DSH | 优雅退出后以原命令重新拉起 |

「关闭 / 重启」会列出将被中断的会话任务确认；这些是用户主动发起的即时操作。

### 模型工具 `dsh_restart`

```jsonc
// 参数
{
  "reason": "重新加载已更新好的插件",           // 必填，显示在审批卡片里
  "resume": "重启完成，请继续完成 X 并汇报"    // 可选：重启后自动触发回复的消息
}
```

流程：调用 → 审批卡片（允许一次 / 拒绝）→ 工具返回「已登记：本轮回复输出完成后自动重启 DSH…」→ 本轮回复输出结束（`turn/end`）→ 1.2 秒后 helper 优雅重启 → 新宿主打开会话 → 若带了 `resume`，插件发一条通知触发新回合。

典型用法：调用方在 `reason` 里写清重启原因，在 `resume` 里写重启后要继续的任务（例如 `resume: "继续完成 X 并汇报结果"`）。

同一时间只允许一个待执行的重启；审批被拒或超时都不会重启。

### 状态与日志

```
~/.dsh/dsh-restart-plus/
├── restart-plus.log          # 插件日志：tool 登记 / turn-end / restart 调度 / resume followup
├── helper-restart-*.log      # helper 每次重启的逐步日志
├── handoff-restart-*.json    # helper 交接文件（目标 pid、端口、重启命令）
├── pending-turn-restart.json # 已登记、等 turn/end 的重启（重启前自动删除）
├── resume.json               # 待发的续接消息（发出即删；15 分钟过期）
├── probe.enabled             # 可选：放了这个文件才开启诊断探针（默认关闭，见「诊断探针」）
├── crash-probe.jsonl         # 探针启用时：host 内存/事件循环采样（每 2 秒一行，4MB 滚动）
└── heap/                     # 探针启用时：heap-<pid>-<uptime>.heapsnapshot 峰值快照
```

## 工作原理

```
用户点击标题栏按钮 ──► POST /api/dsh-restart-plus/restart ──► helper（分离进程）
                                                                  │
模型调用 dsh_restart ─► tools/pre-execute 返回 ask ─► 用户允许       │
        │                                                          ▼
        ▼                                                WM_ENDSESSION + WM_CLOSE
   只登记 pendingTurn                                     → 等 shell 自己退出
        │                                                → 等端口释放
        ▼                                                → 原命令 relaunch
   监听 session/event 的 turn/end                          → 等新窗口出现（≤60s）
        │                                                → 写 helper log
        ▼
   1.2s 后交 helper ────────────────────────────────────────┘
                                                                  │
新宿主启动 ─► 读 resume.json ─► 等 host main() 的 {type:"ready"} IPC ─►（可选静默窗）─► agents.list() 找目标会话的 agent ─► agent.followup(消息)
```

- **host**（`lib/index.js`）：供电路由 `/api/dsh-restart-plus/{health,plan,tasks,shutdown,restart}`（loopback + Host/Origin 校验 + connection fence）；注册 `dsh_restart` 工具与 `tools/pre-execute` 审批；监听 `session/event` 的 `turn/end`；启动时轮询 `resume.json`。
- **client**（`lib/client.js`）：把电源按钮挂进标题栏带（`[data-windows-titlebar]` 时；否则回退到会话头部角落/浮动）；渲染菜单并请求本地上面的路由。
- **helper**（`lib/helper.cjs`）：与宿主分离、在宿主退出后仍存活的重启执行者（继承自 dsh-power-menu）。

## 已知风险与诊断

### 重启 / 续接与 host 崩溃风险

请知悉：**通过重启类插件重启 DSH 有遇到宿主（host）进程原生退出的风险，而且这并不完全是插件造成的**。

- 现象：Windows 弹窗「DeepSeek Harness 无法使用：dsh desktop host exited with 4294930435」（十六进制 `0xFFFF7003`）。DSH 0.4.0-rc.1 的 desktop host 是以 `ELECTRON_RUN_AS_NODE=1` 运行的 Electron-as-Node 子进程；隔离实验表明这个退出码与 V8 堆耗尽（OOM）一致（stderr 只有 `crashpad_client_win.cc:867 not connected`，无 JS 栈、无 .dmp）。这是宿主侧的问题（V8 指针压缩把堆上限硬顶在约 4GB，且该模式无崩溃转储），插件无法根治。
- 与重启续接的关联：实测的 host 崩溃都发生在 host 启动后的前 2 分钟内（11–108 秒），多数紧跟重启后的自动续接；探针在 host 启动后 15–50 秒观测到 1–2GB 的堆/RSS 高峰（大量插件源码与工具描述字符串的加载、事件循环单次卡顿可达数秒）。本插件重启后会自动续接触发新一轮对话，正好可能落在这个窗口里。
- 建议：若你在重启后短时间内遇到过 `0xFFFF7003`，可以 ① 设置 `DSH_RESTART_PLUS_RESUME_READY_QUIET_MS=30000`（或 60000），让续接等 host 就绪后再多等一会儿；② 不需要续接时不要填 `resume`；③ 避免用重启做高频压测；④ 关注 DSH 版本更新。会话本身不会丢（事件已落盘，重新打开 DSH 可恢复）。

### 诊断探针（opt-in，默认关闭）

插件内置了一个轻型诊断探针，**默认完全关闭**：不写采样文件、不抓堆快照、不改 `process.report`。只有你显式开启后才工作，适合排查上面的不明崩溃。

开启方式（任一即可，重启 host 后生效）：

```bash
set DSH_RESTART_PLUS_PROBE=1          # cmd（或 PowerShell: $env:DSH_RESTART_PLUS_PROBE="1"）
# 或者直接建一个空文件：
mkdir "%USERPROFILE%\.dsh\dsh-restart-plus" 2>nul & type nul > "%USERPROFILE%\.dsh\dsh-restart-plus\probe.enabled"
```

开启后会产生：

- `~/.dsh/dsh-restart-plus/crash-probe.jsonl`（每 2 秒一行，4MB 滚动）：`rssMB / heapUsedMB / heapTotalMB / externalMB / arrayBuffersMB / activeHandles / activeRequests / elDelay{meanMs,maxMs,p99Ms}` 采样；以及事件标记 `host-start`（含 `heapLimitMB`、`cwd`、`execArgv`、node 版本）、`host-ready-ipc`、`host-ready-seen`、`resume-probe`、`resume-followup-sent`、`host-stop`、`heap-snapshot`。崩溃是突然的，所以文件最后一行就是崩溃前 ≤2 秒的现场。
- `~/.dsh/dsh-restart-plus/heap/heap-<pid>-<uptimeMs>.heapsnapshot`（每个 host 进程最多一份）：`heapUsedMB` ≥ `DSH_RESTART_PLUS_HEAP_SNAPSHOT_MB`（默认 900，设 0 关闭快照）时用 `v8.writeHeapSnapshot()` 抓的峰值快照，可用 Chrome DevTools → Memory → Load 分析 Retainers/Statistics。**注意**：这是一次同步写入，单份约数百 MB、会让 host 卡顿数秒。
- 若 DSH 的 host 启动参数带了 `--heapsnapshot-near-heap-limit=N`，接近 V8 堆上限时 V8 还会在 host 的 `cwd`（`host-start.cwd` 字段）写 `Heap.<时间>.<pid>.<seq>.heapsnapshot`——这是判断「崩前是否真的冲到 4GB 上限」的直接证据。

关闭：删掉 `probe.enabled` 文件并取消环境变量即可；已有的 `crash-probe.jsonl` / `heap/` 可随时手动删除。

环境变量一览：

| 变量 | 默认 | 说明 |
|---|---|---|
| `DSH_RESTART_PLUS_PROBE` | 关闭 | `1`/`true`/`on`/`yes` 开启探针；或放 `probe.enabled` 文件 |
| `DSH_RESTART_PLUS_HEAP_SNAPSHOT_MB` | `900` | 探针启用时抓峰值快照的 heapUsed 阈值（MB）；`0` 关闭快照 |
| `DSH_RESTART_PLUS_RESUME_READY_QUIET_MS` | `0` | host ready 后、resume followup 前的额外静默（ms，0–120000） |

## 限制与说明

- 仅桌面端（`ELECTRON_RUN_AS_NODE=1` 下的 dsh web 不支持，会把请求拒掉并返回提示）。
- `resume` 消息的 `source.kind` 是 `plugin:dsh-restart-plus`；在 UI 里它显示为一条「收到执行请求」的通知消息。
- 手动关闭 DSH 不会触发任何续接；续接只在通过本插件重启且带了 `resume` 时发生一次。
- 重启后的端口会变化（DSH 自行选择），helper 不依赖旧端口。
- 审批提示的本地化键为小写语言 id（`zh` / `zh-cn` / `en`）；DSH 的 `resolveText` 按小写语言 id 取键，写 `zh-CN` 会回退到英文。
- **DSH 0.4.0-rc.1**：标题栏电源菜单的「重启 DSH」与 `dsh_restart` 的「turn/end 后自动重启 + `resume` 续接」均已实测可用（后者可在 `~/.dsh/dsh-restart-plus/restart-plus.log` 里看到 `resume: followup sent`）。注意：在 0.4.0-rc.1 上走 `dsh_restart` 自动重启时，旧窗口可能弹一次「DeepSeek Harness 无法使用 / host exited with …」的错误对话框；此时新宿主通常已经启动并完成续接——关掉弹框后手动打开 DSH 即可（会话与续接都在）。`helper-restart-*.log` 可确认新窗口是否就绪。

## 开发

```bash
node --check lib/index.js && node --check lib/client.js && node --check lib/helper.cjs && node --check lib/probe.js
npm pack --dry-run
```

文件：

```
lib/index.js       host 插件（路由、工具、审批、turn-end 监听、resume followup）
lib/client.js      浏览器侧（标题栏按钮 + 电源菜单）
lib/helper.cjs     分离重启 helper（优雅退出 + relaunch + 窗口就绪检测）
lib/probe.js       诊断探针（默认关闭，opt-in：crash-probe 采样 + 峰值 heap snapshot）
cordis.patch.yml   bundle patch（把插件挂进 profile）
docs/screenshots/  展示截图
screenshots.json   商店详情页截图清单
```

## 致谢与许可

- 基于 [xichen-62/dsh-power-menu](https://github.com/xichen-62/dsh-power-menu)（MIT）：电源菜单 UI、路由围栏、分离 helper 与重启策略。
- 参考了 [7gzgn/dsh-restart-planner](https://github.com/7gzgn/dsh-restart-planner)（MIT）的「让 agent 自己排程重启 + 重启后报告」思路；未引入它的 dryRun / cancel / quietSeconds / 目标显式指认等机制，只保留核心链路。
- 本项目自身代码以 MIT 许可发布，见 [LICENSE](LICENSE)。
