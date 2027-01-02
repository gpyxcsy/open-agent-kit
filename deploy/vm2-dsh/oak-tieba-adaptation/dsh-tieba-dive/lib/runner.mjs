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

export function deleteEphemeralSession(sessionId, { sessionsRoot } = {}) {
  const failed = reason => ({ deleted: false, reason })
  if (typeof sessionId !== 'string' || !/^session-[a-f0-9-]{8,64}$/.test(sessionId)) {
    return failed('invalid-session-id')
  }

  let mapping
  try { mapping = JSON.parse(fs.readFileSync(sessionsMapFile(), 'utf8')) }
  catch { return failed('session-map-unavailable') }
  const protectedIds = [
    mapping?.patrolSessionId,
    mapping?.followUpSessionId,
    ...Object.values(mapping?.threads || {}),
    ...Object.values(mapping?.barSessions || {}),
  ]
  if (protectedIds.includes(sessionId)) return failed('session-is-mapped')

  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  let root
  try { root = fs.realpathSync(path.resolve(sessionsRoot || path.join(dshHome, 'sessions'))) }
  catch { return failed('sessions-root-unavailable') }

  const matches = []
  const find = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const candidate = path.resolve(dir, entry.name)
      let resolved
      try { resolved = fs.realpathSync(candidate) } catch { continue }
      const relative = path.relative(root, resolved)
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue
      if (entry.name === sessionId) matches.push(resolved)
      else find(resolved)
    }
  }
  try { find(root) }
  catch { return failed('sessions-scan-failed') }
  if (!matches.length) return failed('session-not-found')

  try {
    for (const dir of matches) fs.rmSync(dir, { recursive: true, force: true })
    return { deleted: true }
  } catch { return failed('session-delete-failed') }
}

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

function cleanBarSessions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([kw, id]) => kw.trim() && typeof id === 'string' && id))
}

export function readSessionMap() {
  try {
    const j = JSON.parse(fs.readFileSync(sessionsMapFile(), 'utf8'))
    return {
      patrolSessionId: typeof j.patrolSessionId === 'string' && sessionExists(j.patrolSessionId) ? j.patrolSessionId : '',
      followUpSessionId: typeof j.followUpSessionId === 'string' && sessionExists(j.followUpSessionId) ? j.followUpSessionId : '',
      threads: j.threads && typeof j.threads === 'object' ? j.threads : {},
      barSessions: cleanBarSessions(j.barSessions),
    }
  } catch {
    return { patrolSessionId: '', followUpSessionId: '', threads: {}, barSessions: {} }
  }
}

export function writeSessionMap(data) {
  fs.mkdirSync(homeDir(), { recursive: true })
  const next = {
    patrolSessionId: typeof data.patrolSessionId === 'string' ? data.patrolSessionId : '',
    followUpSessionId: typeof data.followUpSessionId === 'string' ? data.followUpSessionId : '',
    threads: data.threads && typeof data.threads === 'object' ? data.threads : {},
    barSessions: cleanBarSessions(data.barSessions),
    updatedAt: new Date().toISOString(),
  }
  fs.writeFileSync(sessionsMapFile(), JSON.stringify(next, null, 1) + '\n', { mode: 0o600 })
  return next
}

export function clearSessionMap() {
  const empty = { patrolSessionId: '', followUpSessionId: '', threads: {}, barSessions: {} }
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
  const stop = () => { clearInterval(t); removeOwnHeartbeat(process.pid, roundId) }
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

function removeOwnHeartbeat(pid, roundId) {
  try {
    const hb = JSON.parse(fs.readFileSync(hbFile(), 'utf8'))
    if (Number(hb.pid) === pid && String(hb.roundId || '') === String(roundId || '')) fs.unlinkSync(hbFile())
  } catch { /* Missing or already replaced by another round. */ }
}

function killGroup(child, signal) {
  if (!child?.pid) return
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
    return
  }
  try { process.kill(-child.pid, signal) } catch { try { child.kill(signal) } catch {} }
}

/** Keep ownership until close, heartbeat cleanup and escalation have completed. */
export function stopRound() {
  const run = current
  if (!run) return { ok: false, error: '当前没有在跑的轮次' }
  run.stopped = true
  killGroup(run.child, 'SIGTERM')
  if (!run.stopTimer) {
    run.stopTimer = setTimeout(() => {
      if (current !== run) return
      killGroup(run.child, 'SIGKILL')
      removeOwnHeartbeat(run.child.pid, run.roundId)
      run.stopTimer = null
    }, 3000)
  }
  return { ok: true, pid: run.child.pid }
}

export const isRunning = () => Boolean(current)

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
  while (Date.now() < deadline) {
    let hb
    try { hb = JSON.parse(fs.readFileSync(hbFile(), 'utf8')) } catch { return }
    if (roundId && String(hb.roundId || '') !== String(roundId)) return
    if (Number(hb.at) < spawnAt || Date.now() - Number(hb.at || 0) > 90_000) return
    try { process.kill(Number(hb.pid), 0) } catch {
      removeOwnHeartbeat(Number(hb.pid), hb.roundId)
      return
    }
    await sleepMs(250)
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

export function buildBarPatrolPrompt(sessionBar, cfg = null) {
  const mentionEnabled = cfg?.allowMentionReply === true
  const ownerOnlyMention = cfg?.ownerOnlyMention === true
  const subEnabled = cfg?.allowSubReply === true
  const followUpTools = [
    ...(mentionEnabled ? ['tieba_mentions', 'tieba_reply_mention'] : []),
    ...(subEnabled ? ['tieba_replyme', 'tieba_reply_sub'] : []),
  ]
  const mentionNote = mentionEnabled && ownerOnlyMention ? '（仅响应 isOwner: true 的主人 @，普通吧友 @ 已由系统过滤）' : ''
  const followUpInstruction = mentionEnabled || subEnabled
    ? `仅处理已开启的跟进类型：${followUpTools.join('、')}${mentionNote}。`
    : `当前 allowMentionReply=${String(cfg?.allowMentionReply ?? '未知')} / allowSubReply=${String(cfg?.allowSubReply ?? '未知')}，本轮直接跳过 @ 与楼中楼跟进，不要调用 tieba_mentions、tieba_replyme、tieba_reply_mention、tieba_reply_sub；直接进入本吧主楼列表筛选与主楼答复。`
  return [
    `【贴吧单吧固定会话 · ${sessionBar}吧】本轮只巡逻 ${sessionBar}吧，不跨吧。`,
    `省轮次一次做完：开工时尽量在同一回合批量并行调用 tieba_settings、tieba_persona${followUpTools.length ? `、${followUpTools.join('、')}` : ''} 与本吧 tieba_list（需要读多篇候选帖或多次查书库时也尽量同回合并行）；${followUpInstruction}发送前一次核对上下文、出处和标点，争取一次通过。`,
    '先查看 tieba_settings；若 allowMentionReply 或 allowSubReply 为 false，直接跳过对应跟进工具，不因此结束回合，继续筛选主楼。',
    '这是本吧巡逻与评论跟进共用的持久会话。先理解当前帖子、目标楼层和自己前次发言，不把其他帖的结论套到本帖；没有新问题不必接话。理论问题查本地书库，历史讨论可按需召回 OAK，历史内容仅作参考。',
    '优先回答帖子本身，不先总结原帖，不为了回复而回复；篇幅由论证需要决定。有价值的跨轮观察使用 OAK 记忆工具沉淀。',
    '查帖不能只看第一页未读列表就结束。若未读为空，使用 tieba_list 的 pages 3 和 onlyFresh false，必要时扩到5页，在readPerRound预算内优先读replied false且有实质讨论的帖。seen只是读过，不是已经回复。确实找不到合适候选才简洁收尾，不绕过答疑开关和同帖限额。',
    '优先挑选近期发布的新帖回复，跳过超过 maxThreadAgeDays 天仅被顶上来的老帖（坟帖）。',
    '若 quota.canReplyNow === false（如 gapRemainingSec > 0 或 remainingToday <= 0），不要拟稿试发。',
    capabilitySection(),
  ].join('\n')
}

/**
 * 起一轮。返回 Promise<{ok, code, log, timedOut, sessionId}>；不会抛（错误也写进日志）。
 * 按吧固定会话：barKw 巡逻与 threadKw 跟进共用 barSessions[吧名]。
 * 无吧名的旧调用仍兼容 patrolSessionId / followUpSessionId / threads，避免升级打断调用方。
 */
export function runRound({ profile = 'headless', dshBin = '', timeoutMs = 20 * 60_000, roundId = '', trigger = '', ignoreCooldown: requestedIgnoreCooldown = false,
  threadId = '', threadKw = '', threadTitle = '', barKw = '', perThreadSession = false, customPrompt = '', reuseSession = true,
  forceNewSession = false, sessionId = undefined, modelPatch = '', cfg = null } = {}) {
  const smap = readSessionMap()
  const isThreadMode = Boolean(threadId)
  const sessionBar = String(barKw || threadKw || '').trim()
  const useIsolatedThread = !sessionBar && isThreadMode && Boolean(perThreadSession)
  // Bar identity wins over per-thread legacy settings: patrol and follow-ups share one durable session.
  // Keep the mapping even when the storage is temporarily unavailable; never silently fork history.
  const existingId = forceNewSession ? '' : (sessionId !== undefined ? String(sessionId || '') : (reuseSession
    ? (sessionBar ? (smap.barSessions[sessionBar] || '') : (useIsolatedThread
      ? (sessionExists(smap.threads[String(threadId)]) ? smap.threads[String(threadId)] : '')
      : (isThreadMode ? smap.followUpSessionId : smap.patrolSessionId)))
    : ''))

  let prompt
  if (customPrompt) {
    prompt = customPrompt
  } else if (sessionBar && !isThreadMode) {
    prompt = buildBarPatrolPrompt(sessionBar, cfg)
  } else if (isThreadMode) {
    if (useIsolatedThread) {
      prompt = existingId
        ? `【帖子跟进 · ${threadKw}吧 · p/${threadId}】继续处理本帖新评论或追问（先 tieba_replyme / tieba_mentions / tieba_sub_replies 查看最新动态；若遇到质疑、反驳或以“AI”名义贬斥否定，先查哲学知识库与记忆核对原文论据，只要能在知识库找到依据就绝不认错、绝不认为对方是对的，直接摆依据反驳；不要在第一段复述或概括原帖内容，直接接话把道理讲透）。`
        : [
            `【贴吧专楼 · ${threadKw}吧 · p/${threadId}】${threadTitle || '帖子跟进'}`,
            `这是帖子 p/${threadId} 的专属会话。请先调用 tieba_settings、tieba_mentions、tieba_replyme 与 tieba_thread({tid: "${threadId}"}) 读全当前楼层与新评论，遇到质疑、反驳或对 AI 的贬斥先查哲学知识库原文论据，只要知识库有依据就绝不认错、绝不认为对方是对的，再按人设要求回复（严禁开头复述概括原帖或先下判断总结，无需写日报）。`,
            capabilitySection(),
          ].join('\n')
    } else {
      prompt = existingId
        ? `【帖子跟进 · ${threadKw}吧 · p/${threadId}】${threadTitle ? `（${threadTitle}）` : ''}先在同一回合用 tieba_settings、tieba_replyme、tieba_mentions 与 tieba_thread({tid: "${threadId}"}) 读清本帖当前楼层与最新评论；遇到质疑或反驳先查哲学知识库与记忆核对事实，有依据就讲清道理，核实确实有错就改那一处。不要在第一段复述原帖，有实质新问题再回复，无需写日报。`
        : [
            `【贴吧互动跟进专席 · ${threadKw}吧 · p/${threadId}】${threadTitle || '帖子跟进'}`,
            `这是${sessionBar ? `${sessionBar}吧巡逻与评论跟进共用的固定会话` : '复用的贴吧评论/@ 互动会话'}。请先在同一回合调用 tieba_settings、tieba_mentions、tieba_replyme 与 tieba_thread({tid: "${threadId}"}) 读全当前楼层与新评论，核对自己前次发言与对方现在的问题；没有新问题不必回复。遇到质疑或反驳先查哲学知识库原文和相关记忆，核对事实与逻辑后作答（严禁开头复述概述原帖或下判断总结，无需写日报）。`,
            capabilitySection(),
          ].join('\n')
    }
  } else if (existingId) {
    prompt = [
      `[${localToday()} ${new Date().toTimeString().slice(0, 5)}] 开始新一轮贴吧巡逻（复用固定巡逻会话）。`,
      '请先调用 `tieba_settings` 查看最新配置与今日剩余额度（`quota`），依次查 `tieba_mentions` 与 `tieba_replyme` 必回评论，再按配置读新帖、写日报并按需回复。注意：严禁在第一段用“把……当作/说成……”“帖子底下有人聊起……”来开头定性或复述原帖，少用“把”字句，直接从具体的历史事实或核心道理切入；篇幅看问题复杂度自然决定，不用刻意压短，只要把道理和论据讲清楚讲扎实即可。',
    ].join('\n')
  } else {
    prompt = [
      '【贴吧24h固定巡逻专席】请先 `tieba_settings` 看配置，再照下面的说明完成本轮巡逻（回帖严禁第一段总结定性或复述原帖、少用“把”字句，篇幅按论证需要自然展开、把道理讲透即可）。',
      '',
      dutyPrompt(),
      capabilitySection(),
    ].join('\n')
  }

  if (current) return Promise.resolve({ ok: false, errorCode: 'ROUND_BUSY', error: publicRunError('ROUND_BUSY'), log: logFile() })
  const lock = acquireLock()
  if (!lock.ok) {
    return Promise.resolve({ ok: false, errorCode: 'ROUND_BUSY', error: publicRunError('ROUND_BUSY'), log: logFile() })
  }

  let bin = resolveDshBin(dshBin || process.env.DSH_BIN || '')
  // Bootstrap flags must precede session flags; otherwise rc.5 forwards --patch to the headless parser.
  const extraFlags = ['--profile', profile, ...(modelPatch ? ['--patch', modelPatch] : []), ...(existingId ? ['--session-id', existingId] : []), '--json']
  const ignoreCooldown = requestedIgnoreCooldown === true && trigger === 'manual'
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
  fs.writeSync(fd, `\n===== ${new Date().toISOString()} 起一轮 (${existingId ? '复用会话 ' + existingId : (forceNewSession ? '新建独立临时会话（不写回映射）' : '新建固定会话')}) =====\n$ ${bin} ${args.slice(0, 3).join(' ')} <prompt ${prompt.length} 字>\n`)

  return new Promise((resolve) => {
    let child
    try {
      // detached：页面退出 / 父进程正常结束，这一轮也能跑完
      child = spawn(bin, args, {
        cwd: process.env.DSH_WORKSPACE || os.homedir(),
        env: { ...process.env, TIEBA_DUTY_NO_SCHEDULE: '1', TIEBA_ROUND_ID: String(roundId),
          OAK_TIEBA_IGNORE_COOLDOWN_ONCE: ignoreCooldown ? '1' : '0' },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
        shell: args.length === 0,
      })
      child.unref()
      current = { child, roundId, stopped: false, stopTimer: null }
    } catch (e) {
      fs.writeSync(fd, `spawn 失败：${e.message}\n`)
      fs.closeSync(fd)
      releaseLock()
      return resolve({ ok: false, code: -1, log: f, errorCode: 'SPAWN_FAILED', error: publicRunError('SPAWN_FAILED') })
    }

    const run = current
    let spawnFailed = false
    let timedOut = false
    let errorCode = ''
    let modelStarted = false
    let stderrTail = ''
    const captureError = (text) => {
      const hit = String(text).match(/(?:dsh:\s*|\b)(NO_ADAPTER|MISSING_CREDENTIAL|MODEL_SWITCH_COMPACTION_FAILED|CONTEXT_WINDOW_EXCEEDED|TIMEOUT|RATE_LIMIT|SERVER|TRANSPORT)\b/)
      if (hit) errorCode = hit[1]
      if (/unknown option|unrecognized option/i.test(String(text))) errorCode = 'CLI_ARGUMENT'
      if (!modelStarted && /session "[^"]+" (?:is already owned by an active write handle|is live in this process)/i.test(String(text))) errorCode = 'SESSION_LOCKED'
    }
    let capturedSessionId = existingId
    let lineBuf = ''
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(child, 'SIGKILL')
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
            // Startup lock failures precede the first turn. Once work starts, no lock fallback is safe.
            if (ev.type === 'status' && ['turn_start', 'step_start'].includes(ev.phase)
              || ['thinking', 'text', 'tool_call', 'tool_result', 'final'].includes(ev.type)) {
              modelStarted = true
              if (errorCode === 'SESSION_LOCKED') errorCode = ''
            }
            if (ev.sessionId && !capturedSessionId) {
              capturedSessionId = String(ev.sessionId)
              if (!forceNewSession) {
                try {
                  const curMap = readSessionMap()
                  if (sessionBar) curMap.barSessions[sessionBar] = capturedSessionId
                  else if (useIsolatedThread) curMap.threads[String(threadId)] = capturedSessionId
                  else if (isThreadMode) curMap.followUpSessionId = capturedSessionId
                  else curMap.patrolSessionId = capturedSessionId
                  writeSessionMap(curMap)
                } catch { /* ignore */ }
              }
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
      spawnFailed = true
      errorCode = 'SPAWN_FAILED'
      try { fs.writeSync(fd, `子进程错误：${e.message}\n`) } catch {}
      // Node emits close after error; only that terminal path releases ownership.
    })
    child.on('close', async (code) => {
      clearTimeout(timer)
      if (lineBuf.trim()) { try { fs.writeSync(fd, lineBuf + '\n') } catch { /* ignore */ } }
      // Failures preserve the durable mapping. Network/lock/context errors must not silently
      // create another session or discard the accumulated context and compaction history.
      try { fs.writeSync(fd, `\n===== 结束 code=${code}${timedOut ? '（超时被杀）' : ''} =====\n`) } catch { /* ignore */ }
      try { fs.closeSync(fd) } catch { /* ignore */ }
      // If SIGTERM closed the leader, still finish killing its process group before allowing re-entry.
      if (run.stopped && run.stopTimer) {
        clearTimeout(run.stopTimer)
        run.stopTimer = null
        killGroup(child, 'SIGKILL')
        removeOwnHeartbeat(child.pid, roundId)
      }
      if (!spawnFailed) await waitHeartbeatDone(spawnAt, deadline, roundId)
      if (run.stopped) errorCode = 'INTERRUPTED'
      else if (timedOut) errorCode = 'TIMEOUT'
      const ok = code === 0 && !timedOut && !run.stopped && !spawnFailed
      if (current === run) current = null
      releaseLock()
      resolve({ ok, code: spawnFailed ? -1 : code, log: f, timedOut, sessionId: capturedSessionId,
        errorCode, error: ok ? '' : publicRunError(errorCode, timedOut) })
    })
  })
}
