# Changelog

## 0.1.10 — 2026-12-28

- **诊断探针改为 opt-in（默认关闭）**：`crash-probe` 每 2 秒采样、`heap-snapshot` 峰值快照、`process.report` 设置全部默认关闭（不写文件、不抓快照）。开启方式（任一）：环境变量 `DSH_RESTART_PLUS_PROBE=1`（或 `true`/`on`/`yes`），或在 `~/.dsh/dsh-restart-plus/` 放一个 `probe.enabled` 文件。探针启用后 `DSH_RESTART_PLUS_HEAP_SNAPSHOT_MB` 默认 900（设 0 关快照）。
- README 新增「已知风险与诊断」：明确说明重启/自动续接与 host `0xFFFF7003`（4294930435）原生退出的关联（以及这是宿主侧问题：V8 指针压缩 4GB 上限、Electron-as-Node 无 dump），启动后 15–50s 的内存高峰，缓解项（`DSH_RESTART_PLUS_RESUME_READY_QUIET_MS` 等）与探针用法、环境变量表；同步「状态与日志」「开发」的文件列表，`npm run check` 加入 `lib/probe.js`。

## 0.1.9 — 2026-12-28

- 探针 `host-start` 增加 `cwd` 与 `execArgv`：配合 host 启动参数 `--heapsnapshot-near-heap-limit=2`（Node 标志，实测 Electron-as-Node 可用：接近 V8 堆上限时会写 `Heap.<时间>.<pid>.<seq>.heapsnapshot` 到进程 cwd）。用来确认标志确实进了 host，并知道去哪里找崩溃前自动生成的 near-limit 快照。

## 0.1.8 — 2026-12-28

- **峰值 heap snapshot**：探针采样时若 `heapUsedMB >= DSH_RESTART_PLUS_HEAP_SNAPSHOT_MB`（默认 900，设 0 禁用）就在该 host 进程内抓一次 `v8.writeHeapSnapshot()`，落到 `~/.dsh/dsh-restart-plus/heap/heap-<pid>-<uptimeMs>.heapsnapshot`，并写 `heap-snapshot` / `heap-snapshot-failed` 事件到 crash-probe.jsonl。用于在 Chrome DevTools（Memory → Load）里看 Retainers/Statistics，定位启动高峰是谁在分配。快照是同步写，会阻塞几秒，属一次性取证代价。

## 0.1.7 — 2026-12-28

- **一 ready 就 followup**：`DSH_RESTART_PLUS_RESUME_READY_QUIET_MS` 未设置时默认改为 **0**（原 0.1.5/0.1.6 为 45000ms，等待太长）。真正的 ready 信号来自 `process.send` hook 截到的 host main `{type:"ready"}` IPC（实测 host 启动后 ~4.8s 到达）——到达即发 resume followup，不再加静默窗口。环境变量仍可设 0–120000 加缓冲（例如担心与启动 seed 高峰重叠时可设回 45000）。日志：`resume: host ready signal seen (ipc-ready); quiet window 0ms` 后紧接 `resume: followup sent …`。

## 0.1.6 — 2026-12-28

- 探针 `host-start` 行新增 `heapLimitMB`（`v8.getHeapStatistics().heap_size_limit`）。隔离实验确认 **Electron-as-Node 的 V8 堆耗尽（OOM）退出码正是 -36861 / 0xFFFF7003**、stderr 只有 `crashpad_client_win.cc:867 not connected`，与 DSH host 崩溃完全一致；因此需要知道真实 host 的堆上限（独立进程实测默认 4192MB，`--max-old-space-size=48` 时为 144MB）。同时便于观察 heapUsed 是否逼近上限。
- 已在隔离进程验证：`process.abort()` 的退出码是 134 且 stderr 有 `Native stack trace`（与 host 崩溃不符）；`process.report.reportOnFatalError` 与 CLI `--report-on-fatalerror` 在 Electron-as-Node 的 V8 OOM 上都**不会落盘**（无 report 文件）。

## 0.1.5 — 2026-12-28

- **修 0.1.4 的静默窗口 bug**：`Number(process.env.X ?? '')` 在环境变量未设置时得到 `Number('') === 0`，于是 `quiet window 0ms`、host ready 后立刻 followup（实测 uptime 8159ms 就发出了）。现在未设置/空串一律取默认值。默认窗口改为 **45000ms**（从收到 IPC ready 起算，此时 host uptime 约 4.8s，续接落在 uptime ~50s，越过了探针实测 20–41s 的 1.8GB/7.8s 启动高峰）；`DSH_RESTART_PLUS_RESUME_READY_QUIET_MS` 可调（0–120000，显式设 0 才等于不等待）。
- 0.1.4 已验证生效的部分保留：`process.send` hook 成功截到 host 的 `{type:"ready"}`（`host-ready-ipc` @ uptime 4780ms）。

## 0.1.4 — 2026-12-28

- **用真正的 ready 信号**：`apply()` 里包了一层 `process.send`，截住 host main() 在全部插件启动完成、认证装好之后发出的 `{type:"ready", url, injections}`（记 `host-ready-ipc` 标记），resume 等它之后再静默。**静默窗口默认改为 30000ms**（原 5000）：探针实测 host 启动后 20–41s 是 seed/上下文重建高峰（RSS 1.8GB、heap 1.15GB、事件循环单次延迟 7.8s），续接要等它过去；`DSH_RESTART_PLUS_RESUME_READY_QUIET_MS` 可调（0–120000）。0.1.3 的 connection+HTTP 探活降为无 IPC（dsh web）时的后备路径，并把探测失败原因写进日志（`resume: host ready probe: …`，状态变化才打，不刷屏）——0.1.3 就是因为探活一直返回 false 而卡在 `waiting for host ready`，没发出 followup。

## 0.1.3 — 2026-12-28

- **等宿主 ready 再续接（降载）**：调查发现 4 次 host `0xFFFF7003` 原生崩溃全部落在 host 启动后 11–108 秒内，而旧版在 `agents.list()` 里看到目标 agent 就立刻 followup（约启动后 10–25 秒）把刚启动的宿主推进长上下文 resume turn。现在 followup 前先等：① `connection` 服务（fence）已构造；② `GET /api/dsh-restart-plus/health` 能收到 HTTP 响应（host 主进程在全部插件启动完成、认证装好之后才 `process.send({type:"ready"})`）；③ 从首次探测到 ready 起静默 `DSH_RESTART_PLUS_RESUME_READY_QUIET_MS`（默认 5000ms，0–120000）。日志新增 `resume: waiting for host ready …` / `resume: host ready signal seen; quiet window …`，`followup sent` 行附带 uptime 与 waited。原 15 分钟过期与 180 次重试上限保留。
- **崩溃取证探针**：`lib/probe.js` 每 2 秒把 RSS / heap / external / event-loop 延迟 / 活跃句柄追加到 `~/.dsh/dsh-restart-plus/crash-probe.jsonl`（4MB 滚动），并打 `host-start` / `host-stop` / `resume-waiting-host-ready` / `host-ready-seen` / `resume-followup-sent` 事件标记——下次原生崩溃时最后一行就是崩溃前 ≤2 秒的现场。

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
