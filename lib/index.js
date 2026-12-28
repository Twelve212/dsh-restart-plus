/**
 * dsh-restart-plus — host half.
 *
 * 基于 dsh-power-menu 0.1.24（MIT，xichen-62）改造：
 *   1. 保留右上角电源菜单（刷新页面 / 关闭DSH / 重启DSH）与总开关路由；
 *      优雅退出 + 分离 helper 逻辑原样复用 lib/helper.cjs。
 *   2. 新增模型可调用工具 dsh_restart：调用前经 DSH 原生审批（tools/pre-execute
 *      返回 ask → 用户审批/提权）；工具只登记，不立刻重启。
 *   3. 重启时机：等到本会话 turn/end（即本轮回复输出完成）后 1.2s 才把重启交给
 *      helper —— 不在输出中途打断，不会在界面上留下"中断"。
 *   4. 可选续接消息 resume：重启前写到 ~/.dsh/dsh-restart-plus/resume.json；
 *      新宿主启动、本会话打开后由本插件调用 agent.followup(message) 发一条
 *      带 plugin:dsh-restart-plus 来源的用户消息，触发模型回复（同子智能体
 *      完成通知的"这条消息触发了回复"机制）。
 *
 * 路由（沿用 power-menu，前缀改名）：
 *   POST /api/dsh-restart-plus/shutdown
 *   POST /api/dsh-restart-plus/restart
 *   GET  /api/dsh-restart-plus/health
 *   GET  /api/dsh-restart-plus/plan
 *   GET  /api/dsh-restart-plus/tasks
 */
import { spawn } from 'node:child_process'
import { probeMark, startCrashProbe, stopCrashProbe } from './probe.js'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-restart-plus'
export const inject = ['webServer', 'tools']

const BASE = '/api/dsh-restart-plus'
const HELPER = fileURLToPath(new URL('./helper.cjs', import.meta.url))
const STATE_DIR = join(homedir(), '.dsh', 'dsh-restart-plus')
const LOG_PATH = join(STATE_DIR, 'restart-plus.log')
const PENDING_PATH = join(STATE_DIR, 'pending-turn-restart.json')
const RESUME_PATH = join(STATE_DIR, 'resume.json')

/** At-most-once latch: restart and shutdown both end this process. */
let pending = null
/** 已获批、等待本轮 turn/end 后执行的重启：{ sessionId, reason, resume } | null */
let pendingTurn = null
/** 重启已交给 helper（防止 turn/end 重复触发） */
let restarting = false

function note(line) {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* diagnostics must never break the action */
  }
}

function json(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

function readJsonFile(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function writeJsonFile(file, value) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
  } catch (error) {
    note(`write ${file} failed: ${String(error?.message ?? error)}`)
  }
}

function clearFile(file) {
  try { rmSync(file, { force: true }) } catch { /* ignore */ }
}

/** Whether this host is the desktop build's child (Electron main as parent). */
function desktopTarget() {
  if (process.env.ELECTRON_RUN_AS_NODE !== '1') return null
  const mainPid = process.ppid
  if (!Number.isInteger(mainPid) || mainPid <= 1) return null
  const exe = process.execPath
  if (typeof exe !== 'string' || exe === '') return null
  const base = basename(exe).toLowerCase()
  // A plugin-spawned node.exe inherits ELECTRON_RUN_AS_NODE=1. Never mistake
  // it for the desktop executable: killing it would be a silent misfire.
  if (base === 'node.exe' || base === 'node') return null
  return { mainPid, exe, hostPid: process.pid }
}

function resolvePort(ctx) {
  try {
    const port = ctx.webServer?.port
    if (Number.isInteger(port) && port > 0) return port
  } catch {
    /* fall through */
  }
  try {
    const address = ctx.webServer?.server?.address?.()
    if (address !== null && typeof address === 'object' && Number.isInteger(address.port) && address.port > 0) {
      return address.port
    }
  } catch {
    /* fall through */
  }
  return null
}

/**
 * Destructive routes are fenced the same way DSH fences its own API:
 * loopback socket, loopback Host header, no cross-site fetch, and an Origin
 * whose host:port is this server.
 */
function trusted(req) {
  const address = req.socket?.remoteAddress
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') return false
  const { host, origin, 'sec-fetch-site': secFetchSite } = req.headers
  if (typeof host !== 'string') return false
  let hostUrl
  try {
    hostUrl = new URL(`http://${host}`)
  } catch {
    return false
  }
  const hostname = hostUrl.hostname
  if (hostname !== '127.0.0.1' && hostname !== '::1' && hostname !== '[::1]' && hostname !== 'localhost') return false
  if (secFetchSite === 'cross-site') return false
  if (origin === undefined) return true
  if (typeof origin !== 'string' || origin === 'null') return false
  try {
    const originUrl = new URL(origin)
    return originUrl.host === hostUrl.host
  } catch {
    return false
  }
}

/** One job as the confirmation dialog shows it. */
function jobRow(job) {
  return {
    id: String(job.id ?? ''),
    kind: String(job.kind ?? ''),
    label: String(job.label ?? job.kind ?? ''),
    status: String(job.status ?? ''),
    progress: typeof job.progress === 'string' ? job.progress : '',
    startedAt: Number.isFinite(job.startedAt) ? job.startedAt : null,
  }
}

function isLiveJob(job) {
  return job !== null && typeof job === 'object' && (job.status === 'running' || job.status === 'stopping')
}

function lookup(ctx, name) {
  try {
    if (typeof ctx.get === 'function') {
      const direct = ctx.get(name)
      if (direct !== undefined && direct !== null) return direct
    }
  } catch {
    /* fall through to the root lookup */
  }
  try {
    const root = ctx.root
    return typeof root?.get === 'function' ? root.get(name) : undefined
  } catch {
    return undefined
  }
}

/** Snapshot of the work a power transition would interrupt. */
function collectTasks(ctx) {
  const agents = lookup(ctx, 'agents')
  if (agents === null || typeof agents !== 'object' || typeof agents.list !== 'function') {
    return { available: false, active: false, total: 0, sessions: [], ownerless: [] }
  }
  const jobs = lookup(ctx, 'jobs')
  const titles = lookup(ctx, 'sessionTitle')

  const listJobs = (owner) => {
    try {
      const rows = typeof jobs?.list === 'function' ? jobs.list(owner) : undefined
      return Array.isArray(rows) ? rows : []
    } catch {
      return []
    }
  }

  const titleOf = (agent) => {
    try {
      const snapshot = typeof titles?.get === 'function' ? titles.get(agent.session) : undefined
      return typeof snapshot?.title === 'string' ? snapshot.title : ''
    } catch {
      return ''
    }
  }

  let live = []
  try {
    const rows = agents.list()
    if (Array.isArray(rows)) live = rows
  } catch {
    live = []
  }

  const sessions = []
  for (const agent of live) {
    if (agent === null || typeof agent !== 'object') continue
    const running = agent.status === 'running'
    const queuedTurn = Array.isArray(agent.inbox?.nextTurn) ? agent.inbox.nextTurn.length : 0
    const queuedStep = Array.isArray(agent.inbox?.nextStep) ? agent.inbox.nextStep.length : 0
    const owned = listJobs(agent.id)
      .filter((job) => job.owner !== undefined && job.owner !== null && String(job.owner) === String(agent.id))
      .filter(isLiveJob)
      .map(jobRow)
    const queued = queuedTurn + queuedStep
    if (!running && queued === 0 && owned.length === 0) continue
    sessions.push({
      id: String(agent.id ?? ''),
      title: titleOf(agent),
      status: running ? 'running' : 'idle',
      queued,
      jobs: owned,
    })
  }

  const ownerless = listJobs(undefined)
    .filter((job) => isLiveJob(job) && (job.owner === undefined || job.owner === null))
    .map(jobRow)

  return {
    available: true,
    active: sessions.length > 0 || ownerless.length > 0,
    total: sessions.length + ownerless.length,
    sessions,
    ownerless,
  }
}

function fenced(ctx, req, res, sub) {
  const connection = lookup(ctx, 'connection')
  if (connection === undefined || typeof connection.requestRejection !== 'function') return false
  let rejection
  try {
    rejection = connection.requestRejection(req)
  } catch (error) {
    note(`connection fence unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
  if (rejection !== 401 && rejection !== 403) return false
  note(`fenced ${sub}: ${String(rejection)} host=${JSON.stringify(req.headers?.host ?? null)} origin=${JSON.stringify(req.headers?.origin ?? null)}`)
  res.statusCode = rejection
  res.end()
  return true
}

/**
 * Write the handoff file and start the detached helper.
 * @param {'shutdown'|'restart'} mode
 * @param {object} ctx
 */
function schedule(mode, ctx) {
  if (pending !== null) {
    return { ok: false, status: 409, error: `power transition already in progress: ${pending}` }
  }
  const target = desktopTarget()
  if (target === null) {
    return {
      ok: false,
      status: 409,
      error: '仅支持 DeepSeek Harness 桌面版（当前是 dsh web，请用终端里的进程管理方式）',
    }
  }
  if (!existsSync(HELPER)) return { ok: false, status: 500, error: `helper missing: ${HELPER}` }

  pending = mode
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 23)
    const handoffPath = join(STATE_DIR, `handoff-${mode}-${stamp}.json`)
    const logPath = join(STATE_DIR, `helper-${mode}-${stamp}.log`)
    const handoff = {
      mode,
      mainPid: target.mainPid,
      hostPid: target.hostPid,
      exe: target.exe,
      port: resolvePort(ctx),
      delayMs: 1200,
      logPath,
      handoffPath,
      startedAt: new Date().toISOString(),
    }
    writeFileSync(handoffPath, JSON.stringify(handoff, null, 2), 'utf8')
    note(`${mode}: scheduled main=${String(target.mainPid)} host=${String(target.hostPid)} exe=${target.exe} port=${String(handoff.port)} log=${logPath}`)

    const helper = spawn(process.execPath, [HELPER, handoffPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: dirname(HELPER),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    helper.on('error', (error) => {
      note(`${mode}: helper spawn error: ${String(error?.message ?? error)}`)
      pending = null
    })
    helper.unref()
    note(`${mode}: helper pid=${String(helper.pid)}`)
    return { ok: true, status: 202, mode }
  } catch (error) {
    pending = null
    const message = error instanceof Error ? error.message : String(error)
    note(`${mode}: failed to schedule: ${message}`)
    return { ok: false, status: 500, error: message }
  }
}

// ---------------------------------------------------------------------------
// 2026-12-15 新增：模型工具 dsh_restart + 审批（提权）+ 输出完成后重启 + 重启后续接
// ---------------------------------------------------------------------------

const RESTART_TOOL_NAME = 'dsh_restart'

const RESTART_TOOL = {
  name: RESTART_TOOL_NAME,
  description:
    '安排一次 DSH 桌面端重启。调用前会向用户请求审批（提权）；审批通过后也不会立刻重启，'
    + '而是等本轮回复全部输出完成（turn/end）后才执行，不会把消息截成"中断"。'
    + '传了 resume 时：重启完成、宿主重新打开本会话后，会自动以一条用户消息触发你的下一次回复'
    + '（像子智能体完成通知那样），用于接着做重启后的工作。只登记重启，不立即执行。',
  parameters: {
    type: 'object',
    properties: {
      reason: { type: 'string', description: '重启原因；显示在审批提示与日志里' },
      resume: {
        type: 'string',
        description: '可选：重启完成后自动发到本会话的消息（触发你的下一次回复）。省略则重启后不发消息。',
      },
    },
    required: ['reason'],
    additionalProperties: false,
  },
  output: {
    schema: {},
    render: (_args, value) => [{
      type: 'text',
      text: value !== null && typeof value === 'object' && typeof value.message === 'string'
        ? value.message : '',
    }],
  },
  async execute(args, exec) {
    const input = args !== null && typeof args === 'object' ? args : {}
    const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
    const resume = typeof input.resume === 'string' ? input.resume.trim() : ''
    const sessionId = exec?.agent?.session?.id !== undefined ? String(exec.agent.session.id) : ''
    if (sessionId === '') return { ok: false, message: '无法确定当前会话，未安排重启。' }
    if (pendingTurn !== null) {
      return { ok: false, message: '已有一个获批的重启在等待本轮回复结束，不会重复登记。' }
    }
    pendingTurn = { sessionId, reason, resume }
    writeJsonFile(PENDING_PATH, { sessionId, reason, resume, at: new Date().toISOString() })
    note(`tool: restart scheduled after turn — session=${sessionId} reason=${reason} resume=${resume ? resume.slice(0, 100) : '(none)'}`)
    return {
      ok: true,
      message: `已登记：本轮回复输出完成后自动重启 DSH`
        + (resume !== '' ? `；重启后会以消息触发你的回复：「${resume.slice(0, 80)}」` : '；未提供 resume，重启后不会自动发消息。'),
    }
  },
}

// ---------------------------------------------------------------------------
// 2026-12-28：「等宿主 ready 再续接」降载（0.1.3）
// 4 次 host 0xFFFF7003 原生崩溃全部落在 host 启动后 11–108 秒内；原实现只在
// agents.list() 里看到目标 agent 就立即 followup（约启动后 10–25 秒），把
// 刚启动的宿主直接推进长上下文 resume turn。现在先等：
//   1) connection 服务（fence）已构造；
//   2) 本插件的 HTTP 路由能应答（GET /api/dsh-restart-plus/health 有响应——
//      host 主进程在全部插件启动完成、认证装好之后才 process.send({type:"ready"})）；
//   3) 从首次探测到 ready 起再静默 READY_QUIET_MS（默认 5000ms）。
// 全部满足且目标 agent 出现后才 agent.followup。可用环境变量
// DSH_RESTART_PLUS_RESUME_READY_QUIET_MS 调静默窗口（0–120000）。
// ---------------------------------------------------------------------------
const RESUME_READY_QUIET_MS = (() => {
  const env = process.env.DSH_RESTART_PLUS_RESUME_READY_QUIET_MS
  // 注意：未设置或空串必须用默认值——Number('') === 0 曾让 0.1.4 的静默窗口变成 0ms。
  // 2026-12-28 19:4x 十二：45s 太长；真正的 ready 信号（host main 的 process.send({type:"ready"})）
  // 已经能截到（实测 uptime ~4.8s），一 ready 就立刻 followup，不再加静默窗口。
  if (env === undefined || env === '') return 0
  const raw = Number(env)
  return Number.isFinite(raw) && raw >= 0 ? Math.min(raw, 120000) : 0
})()

// host main() 在全部插件 runProfile 完成、认证装好之后才向 Electron shell
// 发 process.send({type:"ready", url, injections})。这是最权威的 ready 信号；
// 本插件 apply 早于它，所以这里包一层 process.send 把它截下来记时间。
const hostReadyState = { ipcReadyAt: 0 }

function hookHostReadySignal() {
  try {
    if (process.__dshRestartPlusReadyHooked === true) return
    if (typeof process.send !== 'function') return
    process.__dshRestartPlusReadyHooked = true
    const originalSend = process.send.bind(process)
    process.send = (message, ...rest) => {
      try {
        if (message !== null && typeof message === 'object' && message.type === 'ready' && hostReadyState.ipcReadyAt === 0) {
          hostReadyState.ipcReadyAt = Date.now()
          probeMark('host-ready-ipc', { uptimeMs: Math.round(process.uptime() * 1000), hasUrl: typeof message.url === 'string' })
        }
      } catch { /* 判别失败绝不能影响原消息 */ }
      return originalSend(message, ...rest)
    }
  } catch { /* 没有 IPC（dsh web 模式）时退回轮询探活 */ }
}

/**
 * 宿主是否已经就绪。优先用 host main() 发出的 IPC `{type:"ready"}`；
 * 没有 IPC 时退回「connection fence 已构造 + 本插件 /health 能应答」。
 * @returns {Promise<{ready: boolean, detail: string}>}
 */
async function hostReadyProbe(ctx) {
  if (hostReadyState.ipcReadyAt > 0) return { ready: true, detail: 'ipc-ready' }
  try {
    const connection = lookup(ctx, 'connection')
    if (connection === undefined || connection === null || typeof connection.requestRejection !== 'function') {
      return { ready: false, detail: 'connection not available' }
    }
    const port = resolvePort(ctx)
    if (!Number.isInteger(port) || port <= 0) return { ready: false, detail: `webServer port=${String(port)}` }
    const res = await fetch(`http://127.0.0.1:${String(port)}${BASE}/health`, {
      method: 'GET',
      signal: AbortSignal.timeout(1500),
    })
    try { await res.arrayBuffer() } catch { /* ignore body */ }
    return { ready: true, detail: `http ${String(res.status)}` }
  } catch (error) {
    return { ready: false, detail: `fetch failed: ${String(error?.message ?? error)}` }
  }
}

/**
 * 重启后由本插件发一条 followup 消息（agent.followup），触发模型回复。
 * 新宿主启动时开始轮询：等宿主 ready（见上）+ 目标会话的 agent 出现 + 静默窗口过后，
 * 发送一次并清除记录。
 */
function startResumeWatch(ctx) {
  const record0 = readJsonFile(RESUME_PATH)
  if (record0 === null) return
  let attempts = 0
  let readySince = 0
  let waitingLogged = false
  let lastProbeDetail = ''
  const tick = async () => {
    const record = readJsonFile(RESUME_PATH)
    if (record === null) return
    const created = Date.parse(String(record.at ?? ''))
    if (!Number.isFinite(created) || Date.now() - created > 15 * 60 * 1000) {
      note('resume: stale record dropped')
      clearFile(RESUME_PATH)
      return
    }
    if (typeof record.sessionId !== 'string' || typeof record.text !== 'string' || record.text.trim() === '') {
      clearFile(RESUME_PATH)
      return
    }
    // 1) 等宿主就绪（降载）：优先 IPC ready 信号，次选 connection fence + 本地探活
    const probe = await hostReadyProbe(ctx)
    if (!probe.ready) {
      if (probe.detail !== lastProbeDetail) {
        lastProbeDetail = probe.detail
        note(`resume: host ready probe: ${probe.detail}`)
        probeMark('resume-probe', { detail: probe.detail, uptimeMs: Math.round(process.uptime() * 1000) })
      }
      if (!waitingLogged) {
        waitingLogged = true
        note('resume: waiting for host ready (IPC ready hook / webServer probe / connection fence)')
        probeMark('resume-waiting-host-ready', { uptimeMs: Math.round(process.uptime() * 1000) })
      }
      scheduleRetry()
      return
    }
    if (readySince === 0) {
      readySince = Date.now()
      note(`resume: host ready signal seen (${probe.detail}); quiet window ${String(RESUME_READY_QUIET_MS)}ms (uptime ${(process.uptime() * 1000).toFixed(0)}ms)`)
      probeMark('host-ready-seen', { uptimeMs: Math.round(process.uptime() * 1000), detail: probe.detail, quietMs: RESUME_READY_QUIET_MS })
    }
    if (Date.now() - readySince < RESUME_READY_QUIET_MS) {
      scheduleRetry()
      return
    }
    const target = String(record.sessionId)
    const agents = lookup(ctx, 'agents')
    let agent = undefined
    try {
      const rows = typeof agents?.list === 'function' ? agents.list() : []
      if (Array.isArray(rows)) {
        for (const candidate of rows) {
          if (candidate === null || typeof candidate !== 'object') continue
          const sid = candidate.session?.id ?? candidate.session ?? candidate.id
          if (sid !== undefined && String(sid) === target) { agent = candidate; break }
        }
      }
    } catch { /* retry */ }
    if (agent !== undefined && typeof agent.followup === 'function') {
      const message = {
        id: `dsh-restart-plus-${Date.now()}`,
        role: 'user',
        content: [{ type: 'text', text: record.text }],
        source: { kind: 'plugin:dsh-restart-plus' },
      }
      try {
        agent.followup(message)
        note(`resume: followup sent to ${target} (uptime ${(process.uptime() * 1000).toFixed(0)}ms, waited ${String(Date.now() - created)}ms)`)
        probeMark('resume-followup-sent', { uptimeMs: Math.round(process.uptime() * 1000), waitedMs: Date.now() - created })
        clearFile(RESUME_PATH)
      } catch (error) {
        note(`resume: followup failed (will retry): ${String(error?.message ?? error)}`)
        scheduleRetry()
      }
      return
    }
    scheduleRetry()
  }
  const scheduleRetry = () => {
    attempts += 1
    if (attempts > 180) {
      note('resume: gave up waiting for the session agent (3 min)')
      clearFile(RESUME_PATH)
      return
    }
    setTimeout(tick, 1000)
  }
  setTimeout(tick, 1500)
}

/** turn/end 到达后延迟 1.2s 把重启交给 helper（等消息落盘/渲染）。 */
function fireDeferredRestart(ctx, req) {
  if (restarting) return
  if (req.resume !== '') {
    writeJsonFile(RESUME_PATH, { sessionId: req.sessionId, text: req.resume, at: new Date().toISOString() })
  } else {
    clearFile(RESUME_PATH)
  }
  const result = schedule('restart', ctx)
  if (!result.ok) {
    note(`deferred restart failed: ${JSON.stringify(result)}`)
    clearFile(RESUME_PATH)
    return
  }
  restarting = true
}

function registerRestartExtras(ctx) {
  // 1) 审批（提权）：对 dsh_restart 的工具调用返回 ask —— DSH 原生审批，
  //    用户点允许才放行；没有可用审批器时 DSH 会按 fail-closed 拒绝。
  ctx.effect(() => ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec?.name !== RESTART_TOOL_NAME) return next()
    const raw = exec.arguments !== null && typeof exec.arguments === 'object' ? exec.arguments : {}
    const why = typeof raw.reason === 'string' ? raw.reason.trim() : ''
    return {
      kind: 'ask',
      reason: `dsh_restart: 重启 DSH（${why || '未填写原因'}）`,
      displayReason: {
        en: `Allow scheduling a DSH restart after this reply finishes? ${why}`.trim(),
        // locale id 必须是小写（DSH 的 resolveText 按小写语言 id 取键，'zh-CN' 大写取不到会回退 en）
        zh: `允许在本轮回复输出完成后重启 DSH 吗？${why}`.trim(),
        'zh-cn': `允许在本轮回复输出完成后重启 DSH 吗？${why}`.trim(),
      },
    }
  }), 'dsh-restart-plus: approval gate')

  // 2) 工具注册
  ctx.effect(() => {
    const unregister = ctx.tools.register(RESTART_TOOL)
    return () => { try { unregister() } catch { /* teardown */ } }
  }, 'dsh-restart-plus: dsh_restart tool')

  // 3) turn/end 监听：本会话回复输出完成后才重启
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end' || pendingTurn === null) return
    const sid = session?.id !== undefined ? String(session.id) : (event.sessionId !== undefined ? String(event.sessionId) : '')
    if (sid !== pendingTurn.sessionId) return
    const req = pendingTurn
    pendingTurn = null
    clearFile(PENDING_PATH)
    const kind = event.data?.reason?.kind ?? 'unknown'
    note(`turn/end (${String(kind)}) observed for ${sid} — restarting in 1.2s`)
    setTimeout(() => fireDeferredRestart(ctx, req), 1200)
  }), 'dsh-restart-plus: restart after turn')

  // 4) 启动时检查是否有"重启后续接消息"待发送
  startResumeWatch(ctx)
}

export function apply(ctx) {
  hookHostReadySignal()
  registerRestartExtras(ctx)
  try {
    startCrashProbe()
    ctx.effect(() => () => stopCrashProbe(), 'dsh-restart-plus: crash probe')
  } catch { /* 探针是可选的 */ }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: BASE,
    handler: (req, res) => {
      let sub = '/'
      try {
        sub = new URL(req.url ?? '/', 'http://x').pathname.slice(BASE.length).replace(/\/+$/u, '') || '/'
      } catch {
        /* keep '/' */
      }

      if (fenced(ctx, req, res, sub)) return

      if (sub === '/health') {
        if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'method not allowed' })
        json(res, 200, {
          ok: true,
          desktop: desktopTarget() !== null,
          pending,
          pendingTurn: pendingTurn !== null,
        })
        return
      }

      if (sub === '/tasks') {
        if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'method not allowed' })
        if (!trusted(req)) {
          note(`forbidden tasks: origin=${JSON.stringify(req.headers.origin ?? null)} host=${JSON.stringify(req.headers.host ?? null)}`)
          return json(res, 403, { ok: false, error: 'forbidden: untrusted power request' })
        }
        json(res, 200, { ok: true, ...collectTasks(ctx) })
        return
      }

      if (sub === '/plan') {
        if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'method not allowed' })
        const target = desktopTarget()
        const reasons = []
        if (target === null) reasons.push('not a desktop host, or the executable looks like node')
        if (!existsSync(HELPER)) reasons.push(`helper missing: ${HELPER}`)
        if (target !== null && !existsSync(target.exe)) reasons.push(`executable missing: ${target.exe}`)
        json(res, 200, {
          ok: reasons.length === 0,
          desktop: target !== null,
          target,
          helper: HELPER,
          logPath: LOG_PATH,
          pending,
          reasons,
        })
        return
      }

      if (sub !== '/shutdown' && sub !== '/restart') {
        return json(res, 404, { ok: false, error: `no dsh-restart-plus endpoint ${sub}` })
      }
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' })
      if (!trusted(req)) {
        note(`forbidden: origin=${JSON.stringify(req.headers?.origin ?? null)} host=${JSON.stringify(req.headers?.host ?? null)} sec=${JSON.stringify(req.headers?.['sec-fetch-site'] ?? null)}`)
        return json(res, 403, { ok: false, error: 'forbidden: untrusted power request' })
      }

      // 手动点「重启/关闭」是用户当场发起：清掉任何排定的 turn-end 重启与待续接消息
      if (sub === '/restart' || sub === '/shutdown') {
        pendingTurn = null
        clearFile(PENDING_PATH)
        clearFile(RESUME_PATH)
      }
      const result = schedule(sub === '/restart' ? 'restart' : 'shutdown', ctx)
      if (!result.ok) return json(res, result.status ?? 500, result)
      json(res, result.status ?? 202, result)
    },
  }), 'dsh-restart-plus: /api/dsh-restart-plus routes')

  const fence = lookup(ctx, 'connection')
  const fenceReady = fence !== undefined && typeof fence.requestRejection === 'function'
  note(`connection fence: ${fenceReady ? 'available' : 'not constructed yet at load time (probed again on every request)'}`)
}

// Some installers/loaders unwrap ESM imports through `default`; keep both
// shapes so a Git install behaves like the locally linked package.
export default { name, inject, apply }
