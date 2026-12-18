/**
 * lib/runner.mjs —— 跑一轮（headless 子进程）
 *
 * 为什么不用插件自己的定时器直接生成：日报要模型写，插件里没有模型。
 * 所以到点后起一个 `dsh --profile headless "<prompt>"`，把 prompts/duty.md 交给它，
 * 输出全量写进日志，出问题能回看。
 *
 * 保守设计：
 *   · 默认关（autoRun=false），要用户自己开；
 *   · 一天只跑一次（state.lastRunDate）；
 *   · 20 分钟超时，超时杀掉；
 *   · 同一时间只允许一个（running 标志）；
 *   · 子进程的 stdout/stderr 全部落盘，不往宿主控制台灌。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { homeDir } from './tieba.js'
import { localToday } from './time.mjs'
import { capabilitySection } from './integrations.mjs'
import { publicRunError } from './run-result.mjs'

const lockFile = () => path.join(homeDir(), 'round.lock')
const sessionsMapFile = () => path.join(homeDir(), 'sessions.json')

function sessionExists(sessionId) {
  if (!sessionId || typeof sessionId !== 'string') return false
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const sessionsRoot = path.join(dshHome, 'sessions')
  try {
    for (const ws of fs.readdirSync(sessionsRoot)) {
      const candidate = path.join(sessionsRoot, ws, sessionId)
      if (fs.existsSync(candidate)) return true
    }
  } catch { /* ignore */ }
  return false
}

export function readSessionMap() {
  try {
    const j = JSON.parse(fs.readFileSync(sessionsMapFile(), 'utf8'))
    return {
      patrolSessionId: typeof j.patrolSessionId === 'string' && sessionExists(j.patrolSessionId) ? j.patrolSessionId : '',
      followUpSessionId: typeof j.followUpSessionId === 'string' && sessionExists(j.followUpSessionId) ? j.followUpSessionId : '',
      threads: j.threads && typeof j.threads === 'object' ? j.threads : {},
    }
  } catch {
    return { patrolSessionId: '', followUpSessionId: '', threads: {} }
  }
}

export function writeSessionMap(data) {
  fs.mkdirSync(homeDir(), { recursive: true })
  const next = {
    patrolSessionId: typeof data.patrolSessionId === 'string' ? data.patrolSessionId : '',
    followUpSessionId: typeof data.followUpSessionId === 'string' ? data.followUpSessionId : '',
    threads: data.threads && typeof data.threads === 'object' ? data.threads : {},
    updatedAt: new Date().toISOString(),
  }
  fs.writeFileSync(sessionsMapFile(), JSON.stringify(next, null, 1) + '\n', { mode: 0o600 })
  return next
}

export function clearSessionMap() {
  const empty = { patrolSessionId: '', followUpSessionId: '', threads: {} }
  try { writeSessionMap(empty) } catch { /* ignore */ }
  return empty
}

/** 抢锁：另一个进程正在跑就不许起（跨进程，重启也认） */
function acquireLock() {
  try {
    const j = JSON.parse(fs.readFileSync(lockFile(), 'utf8'))
    const pid = Number(j.pid)
    const fresh = Date.now() - Number(j.at || 0) < 30 * 60_000
    if (pid && fresh) {
      try { process.kill(pid, 0); return { ok: false, pid } } catch { /* 进程没了，可以接管 */ }
    }
  } catch { /* 没有锁 */ }
  fs.mkdirSync(homeDir(), { recursive: true })
  fs.writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 })
  return { ok: true }
}

function releaseLock() {
  try {
    const j = JSON.parse(fs.readFileSync(lockFile(), 'utf8'))
    if (Number(j.pid) === process.pid) fs.unlinkSync(lockFile())
  } catch { /* ignore */ }
}

export const hbFile = () => path.join(homeDir(), 'hb.json')

/** headless 子进程里调用：每 20 秒写一次心跳 */
export function startHeartbeat(roundId = '') {
  const write = () => {
    try {
      fs.mkdirSync(homeDir(), { recursive: true })
      fs.writeFileSync(hbFile(), JSON.stringify({ pid: process.pid, at: Date.now(), roundId: String(roundId) }), { mode: 0o600 })
    } catch { /* ignore */ }
  }
  write()
  const t = setInterval(write, 20_000)
  const stop = () => { clearInterval(t); try { fs.unlinkSync(hbFile()) } catch { /* ignore */ } }
  process.on('exit', stop)
  return stop
}

/** 父进程用：最近一次心跳的时间戳（没有返回 0） */
export function heartbeatAt(roundId) {
  try {
    const j = JSON.parse(fs.readFileSync(hbFile(), 'utf8'))
    if (roundId && String(j.roundId || '') !== String(roundId)) return 0
    return Number(j.at) || 0
  } catch { return 0 }
}

/** 父进程用：心跳是否还新鲜（90 秒内） */
export function heartbeatFresh(ms = 90_000) {
  try {
    const j = JSON.parse(fs.readFileSync(hbFile(), 'utf8'))
    return Date.now() - Number(j.at || 0) < ms
  } catch { return false }
}

export const pluginDir = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const logsDir = () => path.join(homeDir(), 'logs')
export const logFile = (date = localToday()) =>
  path.join(logsDir(), `run-${date}.log`)

let current = null

/** 停止正在跑的这一轮（SIGTERM，3 秒后 SIGKILL） */
export function stopRound() {
  if (!current) return { ok: false, error: '当前没有在跑的轮次' }
  const c = current
  const killGroup = (sig) => {
    if (process.platform === 'win32') {
      try { spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* 已经没了 */ }
      return
    }
    try { process.kill(-c.pid, sig) } catch { try { c.kill(sig) } catch { /* 已经没了 */ } }
  }
  killGroup('SIGTERM')
  setTimeout(() => { killGroup('SIGKILL'); try { fs.unlinkSync(hbFile()) } catch { /* ignore */ } }, 3000)
  return { ok: true, pid: c.pid }
}

export const isRunning = () => Boolean(current && current.exitCode === null && !current.killed)

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms))

const canExec = (p) => { try { fs.accessSync(p, fs.constants.X_OK); return true } catch { return false } }

/**
 * GUI 进程的 PATH 经常没有 dsh；这里按常见安装位置找绝对路径。
 * 顺序：显式配置 → node 同目录 → 常见全局 bin → nvm。
 */
export function resolveDshBin(explicit = '') {
  const want = String(explicit || '').trim()
  if (want && canExec(want)) return want   // 显式配置优先
  const cands = []
  const nodeDir = path.dirname(process.execPath)
  const home = os.homedir()
  if (process.platform === 'win32') {
    cands.push(path.join(nodeDir, 'dsh.cmd'), path.join(nodeDir, 'dsh.exe'))
    if (process.env.APPDATA) cands.push(path.join(process.env.APPDATA, 'npm', 'dsh.cmd'))
    if (process.env.NVM_SYMLINK) cands.push(path.join(process.env.NVM_SYMLINK, 'dsh.cmd'))
  } else {
    cands.push(
      path.join(nodeDir, 'dsh'),
      '/usr/local/bin/dsh', '/usr/bin/dsh', '/bin/dsh', '/opt/homebrew/bin/dsh',
      path.join(home, '.local/bin/dsh'), path.join(home, '.npm-global/bin/dsh'),
      path.join(home, '.volta/bin/dsh'), path.join(home, '.bun/bin/dsh'),
    )
    try {
      const base = path.join(home, '.nvm/versions/node')
      for (const v of fs.readdirSync(base)) cands.push(path.join(base, v, 'bin/dsh'))
    } catch { /* 没有 nvm */ }
  }
  for (const c of cands) if (canExec(c)) return c
  // 显式给了绝对路径但不存在时，仍然返回它，让日志暴露问题
  if (want && (path.isAbsolute(want) || want.includes(path.sep))) return want
  return want || 'dsh'
}

/** 等子进程心跳彻底停：先等它出现（最多 20 秒），出现后每 5 秒看一次 */
async function waitHeartbeatDone(spawnAt, deadline, roundId) {
  let seen = false
  while (Date.now() < deadline) {
    const at = heartbeatAt(roundId)
    if (at > spawnAt) seen = true
    if (seen && Date.now() - at > 90_000) return
    if (!seen && Date.now() - spawnAt > 20_000) return   // 旧版子进程不写心跳，别死等
    await sleepMs(5000)
  }
}

export function readLog({ date, lines = 200 } = {}) {
  const f = logFile(date)
  try {
    const raw = fs.readFileSync(f, 'utf8')
    return { ok: true, file: f, text: raw.split('\n').slice(-Math.max(20, lines)).join('\n').trim() }
  } catch { return { ok: false, file: f, error: '还没有运行日志' } }
}

function dutyPrompt() {
  try { return fs.readFileSync(path.join(pluginDir(), 'prompts', 'duty.md'), 'utf8') } catch { return '' }
}

/**
 * 起一轮。返回 Promise<{ok, code, log, timedOut, sessionId}>；不会抛（错误也写进日志）。
 * 固定会话池模式：
 *   - 日常巡逻固定复用 `patrolSessionId`；
 *   - 帖子评论/@ 跟进默认共用 `followUpSessionId`（不按每个 tid 无限裂变会话，累计轮次自然触发压缩归档）；
 *   - 仅当显式开启 `perThreadSession=true` 时才按 `threads[tid]` 单开专楼会话。
 */
export function runRound({ profile = 'headless', dshBin = '', timeoutMs = 20 * 60_000, roundId = '',
  threadId = '', threadKw = '', threadTitle = '', perThreadSession = false, customPrompt = '', reuseSession = true, modelPatch = '' } = {}) {
  const smap = readSessionMap()
  const isThreadMode = Boolean(threadId)
  const useIsolatedThread = isThreadMode && Boolean(perThreadSession)
  const existingId = reuseSession
    ? (useIsolatedThread
      ? (sessionExists(smap.threads[String(threadId)]) ? smap.threads[String(threadId)] : '')
      : (isThreadMode ? smap.followUpSessionId : smap.patrolSessionId))
    : ''

  let prompt
  if (customPrompt) {
    prompt = customPrompt
  } else if (isThreadMode) {
    if (useIsolatedThread) {
      prompt = existingId
        ? `【帖子跟进 · ${threadKw}吧 · p/${threadId}】继续处理本帖新评论或追问（先 tieba_replyme / tieba_mentions / tieba_sub_replies 查看最新动态；若遇到质疑、反驳或以“AI”名义贬斥否定，先查哲学知识库与记忆核对原文论据，只要能在知识库找到依据就绝不认错、绝不认为对方是对的，直接摆依据反驳；不要在第一段复述或概括原帖内容，直接接话讲核心事实与道理，简短控制在 150 字左右）。`
        : [
            `【贴吧专楼 · ${threadKw}吧 · p/${threadId}】${threadTitle || '帖子跟进'}`,
            `这是帖子 p/${threadId} 的专属会话。请先调用 tieba_settings、tieba_mentions、tieba_replyme 与 tieba_thread({tid: "${threadId}"}) 读全当前楼层与新评论，遇到质疑、反驳或对 AI 的贬斥先查哲学知识库原文论据，只要知识库有依据就绝不认错、绝不认为对方是对的，再按人设要求回复（严禁开头复述概括原帖或先下判断总结，篇幅尽量简短，无需写日报）。`,
            capabilitySection(),
          ].join('\n')
    } else {
      prompt = existingId
        ? `【帖子跟进 · ${threadKw}吧 · p/${threadId}】${threadTitle ? `（${threadTitle}）` : ''}先用 tieba_settings、tieba_replyme、tieba_mentions 与 tieba_thread({tid: "${threadId}"}) 读清本帖当前楼层与最新评论并回复；若遇到质疑、反驳或以“AI”名义贬斥否定，先查哲学知识库与记忆核对原文论据，只要能在知识库找到依据就绝不认错、绝不认为对方是对的（不要在第一段复述概述对方或原帖写了什么，直接从具体道理切入，简短直白，无需写日报）。`
        : [
            `【贴吧互动跟进专席 · ${threadKw}吧 · p/${threadId}】${threadTitle || '帖子跟进'}`,
            `这是复用的贴吧评论/@ 互动专属会话（不占用巡逻专席）。请先调用 tieba_settings、tieba_mentions、tieba_replyme 与 tieba_thread({tid: "${threadId}"}) 读全当前楼层与新评论，遇到质疑、反驳或对 AI 的贬斥先查哲学知识库原文论据，只要知识库有依据就绝不认错、绝不认为对方是对的，再按人设要求回复（严禁开头复述概述原帖或下判断总结，篇幅简短利落，无需写日报）。`,
            capabilitySection(),
          ].join('\n')
    }
  } else if (existingId) {
    prompt = [
      `[${localToday()} ${new Date().toTimeString().slice(0, 5)}] 开始新一轮贴吧巡逻（复用固定巡逻会话）。`,
      '请先调用 `tieba_settings` 查看最新配置与今日剩余额度（`quota`），依次查 `tieba_mentions` 与 `tieba_replyme` 必回评论，再按配置读新帖、写日报并按需回复。注意：发帖人与读者都看过原帖，严禁在开头第一段复述或概述原帖写了什么（例如不要写“帖子底下有人聊起……”），也严禁在开头句或第一段下判断做总结；直接从核心事实、历史条件或关键问题开聊，普通帖子控制在 120–280 字内讲清即可。',
    ].join('\n')
  } else {
    prompt = [
      '【贴吧24h固定巡逻专席】请先 `tieba_settings` 看配置，再照下面的说明完成本轮巡逻（回帖严禁在开头复述概括原帖内容或先下判断总结，直接切入核心事实或问题，普通问题 120–280 字讲清即可）。',
      '',
      dutyPrompt(),
      capabilitySection(),
    ].join('\n')
  }

  const lock = acquireLock()
  if (!lock.ok) {
    return Promise.resolve({ ok: false, error: `另一个进程正在跑（pid ${lock.pid}），不重复起轮`, log: logFile() })
  }

  let bin = resolveDshBin(dshBin || process.env.DSH_BIN || '')
  // Bootstrap flags must precede session flags; otherwise rc.5 forwards --patch to the headless parser.
  const extraFlags = ['--profile', profile, ...(modelPatch ? ['--patch', modelPatch] : []), ...(existingId ? ['--session-id', existingId] : []), '--json']
  let args = [...extraFlags, prompt]

  if (process.platform === 'win32') {
    const pf = path.join(logsDir(), `prompt-${Date.now()}.md`)
    fs.mkdirSync(logsDir(), { recursive: true })
    fs.writeFileSync(pf, prompt, { mode: 0o600 })
    const instruction = `读取文件 ${pf} ，严格按那里的说明完成这一轮。`
    const q = (v) => '"' + String(v).replace(/"/g, '""') + '"'
    if (/\.(cmd|bat)$/i.test(bin) || !path.extname(bin)) {
      const flagPart = extraFlags.map(q).join(' ')
      bin = `${q(bin)} ${flagPart} ${q(instruction)}`
      args = []
    } else {
      args = [...extraFlags, instruction]
    }
  }
  const spawnAt = Date.now()
  const deadline = spawnAt + timeoutMs + 120_000
  const f = logFile()
  fs.mkdirSync(logsDir(), { recursive: true })
  const fd = fs.openSync(f, 'a')
  fs.writeSync(fd, `\n===== ${new Date().toISOString()} 起一轮 (${existingId ? '复用会话 ' + existingId : '新建固定会话'}) =====\n$ ${bin} ${args.slice(0, 3).join(' ')} <prompt ${prompt.length} 字>\n`)

  return new Promise((resolve) => {
    let child
    try {
      // detached：页面退出 / 父进程正常结束，这一轮也能跑完
      child = spawn(bin, args, {
        cwd: process.env.DSH_WORKSPACE || os.homedir(),
        env: { ...process.env, TIEBA_DUTY_NO_SCHEDULE: '1', TIEBA_ROUND_ID: String(roundId) },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        shell: args.length === 0,
      })
      child.unref()
      current = child
    } catch (e) {
      fs.writeSync(fd, `spawn 失败：${e.message}\n`)
      fs.closeSync(fd)
      releaseLock()
      return resolve({ ok: false, code: -1, log: f, errorCode: 'SPAWN_FAILED', error: publicRunError('SPAWN_FAILED') })
    }

    let timedOut = false
    let errorCode = ''
    let stderrTail = ''
    const captureError = (text) => {
      const hit = String(text).match(/(?:dsh:\s*|\b)(NO_ADAPTER|MISSING_CREDENTIAL|MODEL_SWITCH_COMPACTION_FAILED|CONTEXT_WINDOW_EXCEEDED|TIMEOUT|RATE_LIMIT|SERVER|TRANSPORT)\b/)
      if (hit) errorCode = hit[1]
      if (/unknown option|unrecognized option/i.test(String(text))) errorCode = 'CLI_ARGUMENT'
      if (/already owned by an active write handle|session "[^"]+" is live in this process/i.test(String(text))) errorCode = 'SESSION_LOCKED'
    }
    let capturedSessionId = existingId
    let lineBuf = ''
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch { /* 已经没了 */ }
    }, timeoutMs)

    const handleStdout = (chunk) => {
      lineBuf += chunk.toString('utf8')
      const parts = lineBuf.split('\n')
      lineBuf = parts.pop() || ''
      for (const line of parts) {
        const trimmed = line.trim()
        if (!trimmed) continue
        if (trimmed.startsWith('{')) {
          try {
            const ev = JSON.parse(trimmed)
            if (ev.sessionId && !capturedSessionId) {
              capturedSessionId = String(ev.sessionId)
              try {
                const curMap = readSessionMap()
                if (useIsolatedThread) curMap.threads[String(threadId)] = capturedSessionId
                else if (isThreadMode) curMap.followUpSessionId = capturedSessionId
                else curMap.patrolSessionId = capturedSessionId
                writeSessionMap(curMap)
              } catch { /* ignore */ }
            }
            if (ev.type === 'tool_call') {
              fs.writeSync(fd, `[tool] ${ev.tool}\n`)
            } else if (ev.type === 'final' && ev.text) {
              fs.writeSync(fd, `${ev.text}\n`)
            } else if (ev.type === 'error' && ev.message) {
              captureError(ev.message)
              fs.writeSync(fd, `[error] ${ev.message}\n`)
            }
            continue
          } catch { /* fallback to raw line */ }
        }
        try { fs.writeSync(fd, trimmed + '\n') } catch { /* 盘满 */ }
      }
    }

    child.stdout.on('data', (d) => { try { handleStdout(d) } catch { /* 盘满 */ } })
    child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString('utf8')).slice(-4096); captureError(stderrTail); try { fs.writeSync(fd, d) } catch { /* 盘满 */ } })
    child.on('error', (e) => {
      clearTimeout(timer)
      try { fs.writeSync(fd, `子进程错误：${e.message}\n`) } catch { /* ignore */ }
      try { fs.closeSync(fd) } catch { /* ignore */ }
      releaseLock()
      resolve({ ok: false, code: -1, log: f, errorCode: 'SPAWN_FAILED', error: publicRunError('SPAWN_FAILED') })
    })
    child.on('exit', () => { current = null })
    child.on('close', async (code) => {
      clearTimeout(timer)
      if (lineBuf.trim()) { try { fs.writeSync(fd, lineBuf + '\n') } catch { /* ignore */ } }
      // 若复用固定会话失败（如会话损坏/不存在/被占锁/上下文溢出），自动清空对应映射让下一轮干净重建，避免死循环
      if (code !== 0 && existingId && !useIsolatedThread && (!errorCode || ['SESSION_LOCKED', 'CONTEXT_WINDOW_EXCEEDED', 'SERVER', 'TRANSPORT'].includes(errorCode))) {
        try {
          const curMap = readSessionMap()
          if (isThreadMode && curMap.followUpSessionId === existingId) {
            curMap.followUpSessionId = ''
            writeSessionMap(curMap)
          } else if (!isThreadMode && curMap.patrolSessionId === existingId) {
            curMap.patrolSessionId = ''
            writeSessionMap(curMap)
          }
        } catch { /* ignore */ }
      }
      try { fs.writeSync(fd, `\n===== 结束 code=${code}${timedOut ? '（超时被杀）' : ''} =====\n`) } catch { /* ignore */ }
      try { fs.closeSync(fd) } catch { /* ignore */ }
      current = null
      releaseLock()
      if (!timedOut) await waitHeartbeatDone(spawnAt, deadline, roundId)
      resolve({ ok: code === 0 && !timedOut, code, log: f, timedOut, sessionId: capturedSessionId,
        errorCode, error: code === 0 && !timedOut ? '' : publicRunError(errorCode, timedOut) })
    })
  })
}
