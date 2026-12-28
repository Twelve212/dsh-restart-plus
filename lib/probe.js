/**
 * dsh-restart-plus — 崩溃取证探针（2026-12-28 新增，0.1.3）。
 *
 * 目的：host 每次 0xFFFF7003 原生崩溃都没有 dump，事后只能靠推测。本探针在
 * host 进程内每 2 秒采一次样（RSS / heap / external / event-loop 延迟 / 活跃句柄），
 * 追加到 ~/.dsh/dsh-restart-plus/crash-probe.jsonl（滚动，最多 4MB）。
 * 崩溃是突然的，所以文件最后一行就是崩溃前 ≤2 秒的现场：
 *   - rss/heap 逼近上限 → 内存型崩溃
 *   - elDelay.maxMs 飙到几百毫秒以上 → 某段同步重活
 *   - 崩前最后事件是 resume-* / host-ready-seen → 对应重启阶段的哪一步
 *
 * 探针只读自身进程状态，每 2 秒一次很小的 append；任何异常都被吞掉，绝不
 * 影响宿主。
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { getHeapStatistics, writeHeapSnapshot } from 'node:v8'

const DIR = join(homedir(), '.dsh', 'dsh-restart-plus')
const FILE = join(DIR, 'crash-probe.jsonl')
const ENABLE_FILE = join(DIR, 'probe.enabled')
const SAMPLE_MS = 2000
const MAX_BYTES = 4 * 1024 * 1024

let timer = null
let hist = null
let snapshotTaken = false

// 诊断探针默认关闭（opt-in）。开启方式（任一）：
//   - 环境变量 DSH_RESTART_PLUS_PROBE=1（或 true/on/yes）
//   - 在 ~/.dsh/dsh-restart-plus/ 下放一个 probe.enabled 文件
// 未开启时：不写 crash-probe.jsonl、不抓 heap snapshot、不改 process.report。
const ENABLED = (() => {
  const env = process.env.DSH_RESTART_PLUS_PROBE
  if (env === '1' || env === 'true' || env === 'on' || env === 'yes') return true
  try { return existsSync(ENABLE_FILE) } catch { return false }
})()

// 峰值 heap snapshot 阈值（MB）。heapUsed 超过它时抓一份 .heapsnapshot（每个 host 进程一次），
// 用于在 DevTools 里看 Retainers 定位分配者。仅当探针启用时生效；设为 0 可禁用；默认 900。
const SNAPSHOT_MB = (() => {
  const env = process.env.DSH_RESTART_PLUS_HEAP_SNAPSHOT_MB
  if (env === undefined || env === '') return 900
  const raw = Number(env)
  return Number.isFinite(raw) && raw >= 0 ? raw : 900
})()

function rotate() {
  try {
    if (statSync(FILE).size > MAX_BYTES) renameSync(FILE, `${FILE}.1`)
  } catch { /* 文件还不存在 */ }
}

/** 打一个事件标记（host-start / host-stop / host-ready-seen / resume-followup-sent ...）。 */
export function probeMark(event, extra = {}) {
  if (!ENABLED) return
  try {
    mkdirSync(DIR, { recursive: true })
    rotate()
    appendFileSync(FILE, `${JSON.stringify({ t: new Date().toISOString(), event, pid: process.pid, ...extra })}\n`, 'utf8')
  } catch { /* 探针绝不打扰宿主 */ }
}

/** 启动采样（幂等：同一进程重复调用只保留一个定时器）。 */
export function startCrashProbe() {
  if (!ENABLED || timer !== null) return
  // 让 Node 在 V8 致命错误时尽量落一份诊断报告（JSON，含 JS 栈与 heap 统计）。
  // 对纯原生访问违例不保证触发，但零成本、无副作用；报告与探针日志同目录。
  try {
    if (process.report && typeof process.report === 'object') {
      process.report.reportOnFatalError = true
      process.report.reportOnSignal = true
      process.report.directory = DIR
      process.report.filename = 'dsh-host-report'
    }
  } catch { /* ignore */ }
  try {
    hist = monitorEventLoopDelay({ resolution: 100 })
    hist.enable()
  } catch {
    hist = null
  }
  // heapLimitMB：实测「0xFFFF7003 = Electron-as-Node 的 V8 堆耗尽」后，这个数决定
  // 崩溃阈值——host 的堆上限到底是多少（默认应为 4192MB，但要在真实 host 里确认）。
  let heapLimitMB = null
  try { heapLimitMB = Math.round(getHeapStatistics().heap_size_limit / 1048576) } catch { /* ignore */ }
  probeMark('host-start', {
    uptimeMs: Math.round(process.uptime() * 1000),
    node: process.version,
    heapLimitMB,
    // cwd：--heapsnapshot-near-heap-limit 把快照写到进程 cwd（文件名 Heap.<ts>.<pid>.<seq>.heapsnapshot）
    cwd: (() => { try { return process.cwd() } catch { return null } })(),
    execArgv: process.execArgv,
  })
  timer = setInterval(() => {
    try {
      const m = process.memoryUsage()
      const el = hist
        ? {
            meanMs: Number((hist.mean / 1e6).toFixed(2)),
            maxMs: Number((hist.max / 1e6).toFixed(2)),
            p99Ms: Number((hist.percentile(99) / 1e6).toFixed(2)),
          }
        : null
      if (hist) hist.reset()
      const mb = (v) => Math.round(v / 1048576)
      const heapUsedMB = mb(m.heapUsed)
      // 峰值快照：只在第一次越过阈值时抓，且同步写（会卡几秒——这是取证代价）
      if (!snapshotTaken && SNAPSHOT_MB > 0 && heapUsedMB >= SNAPSHOT_MB) {
        snapshotTaken = true
        try {
          const snapDir = join(DIR, 'heap')
          mkdirSync(snapDir, { recursive: true })
          const file = join(snapDir, `heap-${process.pid}-${Math.round(process.uptime() * 1000)}.heapsnapshot`)
          writeHeapSnapshot(file)
          probeMark('heap-snapshot', { file, heapUsedMB, uptimeMs: Math.round(process.uptime() * 1000) })
        } catch (error) {
          probeMark('heap-snapshot-failed', { error: String(error?.message ?? error), heapUsedMB })
        }
      }
      probeMark('sample', {
        uptimeMs: Math.round(process.uptime() * 1000),
        rssMB: mb(m.rss),
        heapUsedMB,
        heapTotalMB: mb(m.heapTotal),
        externalMB: mb(m.external),
        arrayBuffersMB: mb(m.arrayBuffers),
        activeHandles: typeof process._getActiveHandles === 'function' ? process._getActiveHandles().length : null,
        activeRequests: typeof process._getActiveRequests === 'function' ? process._getActiveRequests().length : null,
        elDelay: el,
      })
    } catch { /* ignore */ }
  }, SAMPLE_MS)
  timer.unref?.()
}

/** 正常卸载时停掉采样并留一个 host-stop 标记。 */
export function stopCrashProbe() {
  if (timer !== null) {
    clearInterval(timer)
    timer = null
  }
  try { hist?.disable() } catch { /* ignore */ }
  probeMark('host-stop', { uptimeMs: Math.round(process.uptime() * 1000) })
}
