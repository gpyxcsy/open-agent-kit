/**
 * dsh-tieba-scroll —— 主机半端
 * ============================================================================
 * 每天替用户刷几个吧：读帖 → 挑值得看的 → 写日报；可选签到、回帖。
 *
 * 三条红线：
 *   1. 默认只读。签到要开 `autoSign`，回帖要开 `autoReply` 且**必须**带 confirm。
 *   2. 回帖有硬上限：每天 N 条、两条之间至少 M 秒、同帖一天一次。
 *   3. 凭证只存本地 `$DSH_HOME/tieba-duty/cookie.txt`（600），不回显、不进日志。
 *
 * 配置：自己的 `config.json`（lib/config.mjs）+ 设置页控件 + `/api/tieba-duty/config`，
 * 不依赖宿主自动生成的表单 —— 有些版本上那个表单压根不渲染。
 */
import { defineTool as hostDefineTool } from './lib/toolkit.mjs'
import * as tieba from './lib/tieba.js'
import { resolveNotificationTarget } from './lib/reply-target.mjs'
import { readConfig, writeConfig, DEFAULTS, configFile } from './lib/config.mjs'
import { freshState, writeState, audit, replyAuditRows, pruneSeen, today } from './lib/state.mjs'
import { orderBarsForPatrol, computeCooldown, classifyToolDenyCode } from './lib/rotation.mjs'
import { readSchedule, writeSchedule } from './lib/schedule.mjs'
import { appendDiary, readDiary, diaryStats, diaryFile } from './lib/diary.mjs'
import { writeReport, readReport, listReports, reportsDir } from './lib/reports.mjs'
import { toneCheck } from './lib/tone.mjs'
import { runRound, readLog, logFile, stopRound, isRunning, startHeartbeat, heartbeatFresh, heartbeatAt, readSessionMap, clearSessionMap, deleteEphemeralSession } from './lib/runner.mjs'
import { roundAlive } from './lib/round-state.mjs'
import { prepareModelMapping, modelMappingPublicError } from './lib/model-mapping.mjs'
import { readLastRun, writeLastRun, publicRunError } from './lib/run-result.mjs'
import { isValley, nextValley, peakLabel, currentWindow } from './lib/peak.mjs'
import { localStamp } from './lib/time.mjs'
import { checkOutbound } from './lib/guard.mjs'
import { isSameOrigin } from './lib/origin.mjs'
import { readProposals, addProposal, getProposal, setStatus, mergeSamples, appendEvolutionNote } from './lib/evolve.mjs'
import { ensurePersona, readPersona, updatePersona, listVersions, rollback, renderForPrompt, CORE, TRAIT_KEYS, TRAIT_LABELS, getVersion, voiceProfile, mergeCore, extractCoreFromText } from './lib/persona.mjs'
import { applyEvolution, canEvolveToday, readEvolutionState, driftReport, pauseEvolution, resumeEvolution } from './lib/evolution.mjs'
import { observeBar, getStyle, renderStyle, bestSamplesFor, styleSummary, effectiveTraits, MODES, soakEffect, SOAK_EVERY } from './lib/style.mjs'
import { appendTimeline, readTimeline } from './lib/timeline.mjs'
import { ingest as ingestStyle, retrieve as retrieveStyle, librarySummary, exportStyle } from './lib/stylelib.mjs'
import { toText, toJson } from './lib/persona-export.mjs'
import { listImages, addImage, updateImage, removeImage, publicView, usableImages, pickImage, markUsed, imageFile, biasHint, pendingDescriptions } from './lib/images.mjs'
import { writeManifest, readManifests, emitEvent, detect } from './lib/integrations.mjs'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'

function hasCapabilitySafe(cap) {
  try { return readManifests().some((m) => (m.provides || []).includes(cap)) } catch { return false }
}

let VERSION = '0.0.0'
try { VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version } catch { /* ignore */ }
export const name = 'tieba-scroll'
// ⚠️ webServer 不能写进 inject：headless profile 没有这个服务，写进去整个插件会 pending，工具全不可用。
// 这里只声明真正必需的，webServer 在 apply 里按需取。
export const inject = ['tools', 'settings']

let z
try { z = (await import('@deepseek-ai/schemastery')).default } catch { z = null }

/** 宿主表单（有就用，没有也能跑） */
export const Config = !z ? undefined : z.object({
  bars: z.array(z.string()).default(DEFAULTS.bars),
  autoSign: z.boolean().default(false),
  autoReply: z.boolean().default(false),
  replyPerDay: z.natural().default(DEFAULTS.replyPerDay),
  replyGapSec: z.natural().default(30),
})

const log = (...a) => console.log('[tieba-duty]', ...a)

/** 人设：file 优先，其次 text；都没有就返回空串（模型就用默认口吻） */
function resolvePersona(cfg) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const f = String(cfg.personaFile || '').trim()
  if (f) {
    const abs = path.isAbsolute(f) ? f : path.join(home, 'tieba-duty', f)
    try { return { source: abs, text: fs.readFileSync(abs, 'utf8').slice(0, 20000) } } catch {
      return { source: abs, text: '', error: '人设文件读不到：' + abs }
    }
  }
  return { source: '', text: String(cfg.personaText || '') }
}

/** 最近一次错误（给设置页红点用）；只在内存里，重启即清 */
let lastError = null
const noteError = (where, e) => {
  lastError = { at: localStamp(), where, message: String((e && e.message) || e) }
  log(`出错（${where}）：${lastError.message}`)
}

/** curl 是网络层的命根子，启动就先看一眼 */
let curlCache = null
/** 候选路径：DSH 进程的 PATH 可能和终端不一样，逐个试绝对路径 */
const CURL_CANDIDATES = [
  process.env.CURL_BIN,
  'curl',
  '/usr/bin/curl',
  '/bin/curl',
  '/usr/local/bin/curl',
  '/system/bin/curl',
  '/data/data/com.termux/files/usr/bin/curl',
].filter(Boolean)

function checkCurl(force = false) {
  if (!force && curlCache && Date.now() - curlCache.at < 5 * 60_000) return curlCache.value
  let value = { ok: false, error: '找不到 curl（网络层的请求都靠它）' }
  for (const bin of CURL_CANDIDATES) {
    try {
      const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 })
      value = { ok: true, version: String(out).split('\n')[0].trim(), bin }
      tieba.setCurlBin(bin)
      break
    } catch { /* 试下一个 */ }
  }
  curlCache = { at: Date.now(), value }
  return value
}

function checkDirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    const f = path.join(dir, '.write-test')
    fs.writeFileSync(f, 'ok'); fs.unlinkSync(f)
    return true
  } catch { return false }
}

function checkHeadless(cfg) {
  let bin = cfg.dshBin || 'dsh'
  try {
    if (process.platform === 'win32') {
      execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', bin, '--version'], { encoding: 'utf8', timeout: 8000 })
    } else {
      execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 8000 })
    }
  } catch (e) {
    return { ok: false, error: '找不到 dsh（定时一轮要用它）' }
  }
  return { ok: true, bin, profile: cfg.headlessProfile }
}

export function apply(ctx, config = {}) {
  // ⚠️ headless 子进程里**不许**再起调度器：否则子进程里的插件又会触发定时器，
  //    子子孙孙一直起（真机上真的发生了，日志里每 1~3 分钟一轮）。
  const NO_SCHEDULE = process.env.TIEBA_DUTY_NO_SCHEDULE === '1'

  // 跨插件报到：写一份能力清单（别人扫 shared/plugins 就知道能搭什么）
  try {
    writeManifest({
      name: 'dsh-tieba-scroll',
      version: VERSION,
      provides: ['tieba.read', 'tieba.reply', 'tieba.digest', 'tieba.events'],
      consumes: hasCapabilitySafe('memory') ? ['memory'] : [],
      note: '贴吧读帖 / 日报 / 签到 / 可选回帖',
    })
  } catch { /* 共享目录写不了不影响主流程 */ }

  // 尽早解析一次 curl 的绝对路径（进程 PATH 可能不含 /usr/bin）
  try { checkCurl(true) } catch { /* 后面还有兜底 */ }

  const cfgOf = () => {
    const c = readConfig(config)
    tieba.setGap(c.requestGapMs)
    tieba.setBreakerEnabled(c.breakerEnabled !== false)
    tieba.setBreakerMinutes(c.breakerMin)
    return c
  }

  // Per-process, per-round metadata only: never retain reply bodies or credentials here.
  let roundDenies = {}
  let roundBudget = { threads: new Map(), settings: null, persona: null, successfulMainReplies: 0 }
  const threadFreshness = new Map()
  const replyTargets = new Map()

  // All manual, scheduled, owner and per-thread rounds use the same model mapping.
  const runModelRound = async (options) => {
    const ignoreCooldown = options.trigger === 'manual' && options.ignoreCooldown === true
    const cfg = cfgOf()
    const initialState = freshState()
    const active = initialState.round
    // Legacy closure-only fakes have no sending configuration or IO helpers.
    const orderedBars = typeof orderBarsForPatrol === 'function'
      ? orderBarsForPatrol(cfg.bars, initialState.barLastReplyAt, initialState.barOrderCursor) : (cfg.bars || [])
    const withCounts = (barKw, item, from, until, before) => ({ bar: barKw, barKw, ...item,
      ...(typeof barRoundCounts === 'function' ? barRoundCounts(barKw, from, until, before) : { sentCount: 0, deniedCount: 0, denyReason: '' }) })
    const runBarRound = async (roundOptions, barKw) => {
      const item = await runRound({ ...roundOptions, barKw, cfg, modelPatch: mapping.patchFile, ignoreCooldown })
      if (item.errorCode !== 'SESSION_LOCKED' || !barKw || roundOptions.forceNewSession) return item
      log(`${barKw}吧固定会话被占用（SESSION_LOCKED），立即改用独立临时会话重试一次，原会话映射未变`)
      const fallback = await runRound({ ...roundOptions, barKw, cfg, modelPatch: mapping.patchFile,
        ignoreCooldown, sessionId: '', forceNewSession: true })
      const currentMap = readSessionMap()
      const mappedIds = new Set([
        currentMap.patrolSessionId,
        currentMap.followUpSessionId,
        ...Object.values(currentMap.threads || {}),
        ...Object.values(currentMap.barSessions || {}),
      ])
      const fallbackSessionId = String(fallback.sessionId || '')
      if (fallback.errorCode !== 'ROUND_BUSY' && fallbackSessionId && !mappedIds.has(fallbackSessionId)) {
        try { deleteEphemeralSession(fallbackSessionId) } catch { /* cleanup must not affect the round result */ }
      }
      if (fallback.ok) {
        const note = '原固定会话正被 Web 页签占用，本轮已用独立临时会话执行并在结束后自动清理（原会话映射未变）'
        log(`${barKw}吧固定会话被占用，已用独立临时会话完成本轮并自动清理，原会话映射未变`)
        return { ...fallback, fallbackSession: true, note }
      }
      log(`${barKw}吧固定会话被占用，独立临时会话回退也未完成`)
      return { ...fallback, fallbackSession: true,
        note: '原固定会话正被 Web 页签占用，已用独立临时会话尝试执行并在结束后自动清理（原会话映射未变）' }
    }
    const startedAt = options.startedAt || active?.startedAt || Date.now()
    let mapping
    let result
    try {
      mapping = await prepareModelMapping({ ctx, profile: options.profile || cfg.headlessProfile,
        provider: cfg.replyProvider, model: cfg.replyModel, reasoningEffort: cfg.replyReasoningEffort })
      if (options.threadId || options.barKw) {
        const from = Date.now()
        const barKw = options.barKw || options.threadKw || ''
        const before = typeof roundDenies !== 'undefined' ? Number(roundDenies[barKw]?.count || 0) : 0
        const item = await runBarRound(options, barKw)
        result = { ...item, barResults: [withCounts(barKw, item, from, Date.now(), before)] }
      } else {
        // Keep a separate durable context per bar, serially under this round's existing quota.
        const results = []
        const stopsRound = item => item.errorCode === 'INTERRUPTED' || item.timedOut || item.errorCode === 'ROUND_BUSY'
        for (const barKw of orderedBars) {
          const qNow = typeof quotaSnapshot === 'function' ? quotaSnapshot(cfg) : {}
          const skipReason = cfg.autoReply && qNow.allowSend
            ? (qNow.remainingToday <= 0 ? 'QUOTA_EXHAUSTED' : (!ignoreCooldown && qNow.gapRemainingSec > 0 ? 'RATE_COOLDOWN' : '')) : ''
          if (skipReason) {
            results.push({ bar: barKw, barKw, ok: true, skipped: true, skipReason,
              ...(skipReason === 'RATE_COOLDOWN' ? { gapRemainingSec: qNow.gapRemainingSec } : {}),
              sentCount: 0, deniedCount: 0, denyReason: skipReason })
            if (skipReason === 'RATE_COOLDOWN') log(`全局冷却中（剩余 ${qNow.gapRemainingSec} 秒），本轮跳过 ${barKw}吧以节省轮次`)
            continue
          }
          const from = Date.now()
          const before = typeof roundDenies !== 'undefined' ? Number(roundDenies[barKw]?.count || 0) : 0
          const item = await runBarRound(options, barKw)
          results.push(withCounts(barKw, item, from, Date.now(), before))
          if (stopsRound(item)) break
          if (item.errorCode === 'SESSION_LOCKED') {
            log(`${barKw}吧会话当前被占用（SESSION_LOCKED），已跳过本吧并继续巡逻其余吧`)
          }
        }
        if (typeof writeState === 'function') {
          const st = freshState()
          st.barOrderCursor = Number(st.barOrderCursor || 0) + 1
          writeState(st)
        }
        // A round-wide stop takes precedence over an earlier per-bar lock failure.
        const failure = results.find(stopsRound) || results.find(item => !item.ok && item.errorCode !== 'SESSION_LOCKED') || results.find(item => !item.ok)
        result = failure || results.at(-1) || { ok: false, error: '没有可巡逻的吧' }
        result = { ...result, barResults: results }
        if (results.length && results.every(item => item.skipReason === 'RATE_COOLDOWN')) {
          const seconds = Math.max(...results.map(item => item.gapRemainingSec))
          result = { ...result, ok: false, errorCode: 'RATE_COOLDOWN',
            error: `全局发帖冷却中，还需等待 ${seconds} 秒，未启动重复轮次。` }
        }
        const locked = results.filter(item => item.errorCode === 'SESSION_LOCKED' && !item.fallbackSession)
        if (locked.length) {
          const succeeded = results.filter(item => item.ok).length
          const failed = results.filter(item => !item.ok).length
          const unattempted = (cfg.bars || []).length - results.length
          const otherFailures = results.filter(item => !item.ok && item.errorCode !== 'SESSION_LOCKED')
          result.ok = false
          result.error = `${succeeded ? '部分贴吧完成' : '本轮贴吧未完成'}（${succeeded}/${(cfg.bars || []).length}）；成功${succeeded}吧，失败${failed}吧` +
            (unattempted ? `，未执行${unattempted}吧` : '') +
            `；以下吧固定会话被占用已跳过：${locked.map(item => item.barKw).join('、')}。` +
            (otherFailures.length ? `其他未完成吧：${otherFailures.map(item => item.barKw).join('、')}。${publicRunError(result.errorCode, result.timedOut)}` : '')
        }
      }
    } catch (error) {
      result = { ok: false, code: -1, errorCode: 'MODEL_MAPPING_FAILED',
        error: publicRunError('MODEL_MAPPING_FAILED') }
      // Mapping errors are intentionally bounded; no raw provider response or credential is retained.
      if (typeof error?.code === 'string' && error.code.startsWith('MODEL_MAPPING_')) {
        result.errorCode = error.code
        result.error = modelMappingPublicError(error)
      }
    } finally { try { await mapping?.cleanup() } catch {} }
    const deliveredFailures = (result.barResults || []).filter(item => !item.ok && item.sentCount > 0)
    if (deliveredFailures.length) result.error = (result.error || publicRunError(result.errorCode, result.timedOut)) +
      deliveredFailures.map(item => `（${item.barKw}吧已成功发出 ${item.sentCount} 条，请勿盲目重跑）`).join('')
    const lastRun = { roundId: options.roundId || active?.id || '', startedAt, finishedAt: Date.now(),
      ok: result.ok === true, code: result.code ?? -1, errorCode: result.errorCode || '',
      error: result.error || '', model: mapping?.selection || { provider: cfg.replyProvider, model: cfg.replyModel },
      ...(result.barResults ? { bars: result.barResults.map(item => ({ bar: item.barKw, ok: item.ok === true,
        sessionId: item.sessionId || '', errorCode: item.errorCode || '', error: item.error || '',
        ...(item.fallbackSession ? { fallbackSession: true, note: item.note } : {}),
        sentCount: item.sentCount || 0, deniedCount: item.deniedCount || 0, denyReason: item.denyReason || '',
        ...(item.skipped ? { skipped: true, skipReason: item.skipReason,
          ...(item.gapRemainingSec !== undefined ? { gapRemainingSec: item.gapRemainingSec } : {}) } : {}) })) } : {}) }
    try { writeLastRun(lastRun) } catch { log('无法保存最近轮次状态，请检查磁盘权限或空间') }
    if (!lastRun.ok) noteError('后台模型轮', lastRun.error)
    else if (lastError?.where === '后台模型轮') lastError = null
    return result
  }

  /** 开一轮：重置本轮计数（每轮上限靠它硬拦） */
  const startRound = (trigger = 'manual') => {
    const st = freshState()
    roundDenies = {}
    roundBudget = { threads: new Map(), settings: null, persona: null, successfulMainReplies: 0 }
    st.round = { id: Date.now(), startedAt: Date.now(), replies: 0, trigger }
    writeState(st)
    log(`开始一轮（${trigger === 'auto' ? '自动' : '手动'}）`)
    try { emitEvent('tieba.round.start', { trigger, roundId: st.round.id }) } catch { /* 事件写不了不影响 */ }
    return st.round
  }
  /** 结束一轮 */
  const endRound = (onlyId) => {
    const st = freshState()
    if (!st.round) return
    if (onlyId && st.round.id !== onlyId) return
    try { emitEvent('tieba.round.end', { roundId: st.round.id, replies: st.round.replies || 0 }) } catch { /* ignore */ }
    st.round = null
    writeState(st)
  }

  /** 签一批吧：kw 指定则只签一个；否则签配置里的，signAllFollowed 时并上全部关注 */
  const doSign = async (kw) => {
    const cfg = cfgOf()
    let bars = kw ? [String(kw)] : [...cfg.bars]
    if (!kw && cfg.signAllFollowed) {
      try { bars = [...new Set([...bars, ...(await tieba.followedForums())])] }
      catch (e) { log(`拉取关注列表失败（只签框里的）：${e.message}`) }
    }
    const out = []
    for (const b of bars) {
      try {
        const r = await tieba.followAndSign(b, { autoFollow: cfg.autoFollow })
        if (r.ok) { const st = freshState(); st.signed[b] = today(); writeState(st) }
        out.push(r)
      } catch (e) { out.push({ ok: false, kw: b, error: e.message }) }
    }
    return out
  }

  const tool = (spec) => {
    const wrapped = {
      ...spec,
      execute: async (...a) => {
        const isReply = ['tieba_reply', 'tieba_reply_sub', 'tieba_reply_mention'].includes(spec.name)
        const finish = value => {
          if (!isReply || value?.ok !== false) return value
          const reasonCode = value.reasonCode || classifyToolDenyCode(value.error)
          const args = a[0] || {}
          const kw = String(args.kw || replyTargets.get(String(args.postId || args.subId || '')) ||
            freshState().replied?.[String(args.tid)]?.kw || '').trim()
          const previous = roundDenies[kw]
          roundDenies[kw] = { count: Number(previous?.count || 0) + 1, lastReason: reasonCode }
          // Metadata only, also visible to the parent patrol across headless processes.
          audit({ kind: 'reply-denied', kw, reasonCode })
          return { ...value, reasonCode }
        }
        try { return finish(await spec.execute(...a)) } catch (e) {
          if (isReply) return finish({ ok: false, error: String(e?.message || e) })
          noteError('工具 ' + spec.name, e); throw e
        }
      },
    }
    try { ctx.tools.register(hostDefineTool(wrapped)) } catch (e) {
      log(`工具 ${spec.name} 没注册上（不影响别的）：${e?.message ?? e}`)
    }
  }
  // 返回「对象」而不是 JSON 字符串：宿主的 output.schema 是 object，字符串会被判校验失败
  const json = (v) => v

  // 读取 OAK 可编辑硬门禁策略（用于展示和告知模型今日精确剩余额度）
  const readOakGuard = () => {
    const policyPath = process.env.OAK_TIEBA_GUARD_POLICY_FILE || '/var/lib/oak-tieba-shared/guard-policy.json'
    const statePath = path.join(path.dirname(configFile()), 'oak-guard-state.json')
    let policy = {}
    let gstate = {}
    try { policy = JSON.parse(fs.readFileSync(policyPath, 'utf8')) } catch {}
    try { gstate = JSON.parse(fs.readFileSync(statePath, 'utf8')) } catch {}
    const nowChina = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
    const dailyUsed = gstate && gstate.date === nowChina ? Number(gstate.daily || 0) : 0
    // Only count today's non-followup pending reservations against the daily main-reply quota.
    const pendingCount = gstate && gstate.pending && typeof gstate.pending === 'object'
      ? Object.values(gstate.pending).filter((p) => p && p.kind !== 'followup' && p.date === nowChina).length
      : 0
    return { policy, dailyUsed, pendingCount, nowChina }
  }
  const quotaSnapshot = (cfg = cfgOf()) => {
    const st = freshState()
    const { policy, dailyUsed, pendingCount } = readOakGuard()
    const allowSend = process.env.OAK_TIEBA_ALLOW_SEND === '1' || policy.allowSend === true
    const pluginLimit = Number(cfg.replyPerDay ?? 10)
    const oakLimit = policy.dailyReplyLimit !== undefined ? Number(policy.dailyReplyLimit) : pluginLimit
    const effectiveLimit = Math.max(0, Math.min(pluginLimit, oakLimit))
    const usedToday = Math.max(Number(st.replies || 0), dailyUsed + pendingCount)
    const remainingToday = allowSend && cfg.autoReply ? Math.max(0, effectiveLimit - usedToday) : 0
    const threadLimit = policy.threadReplyLimit !== undefined ? Number(policy.threadReplyLimit) : 3
    const followUpLimit = policy.followUpPerFloorLimit !== undefined ? Number(policy.followUpPerFloorLimit) : Number(cfg.followUpPerFloor ?? 3)
    const cooldown = computeCooldown(cfg, st.lastReplyAt)
    return {
      ...cooldown,
      canReplyNow: allowSend && cfg.autoReply && remainingToday > 0 && cooldown.gapRemainingSec === 0,
      remainingRound: Math.max(0, Number(cfg.replyPerRound || 1) - Number(st.round?.replies || 0)),
      barLastReplyAt: { ...st.barLastReplyAt },
      orderedBars: orderBarsForPatrol(cfg.bars, st.barLastReplyAt, st.barOrderCursor),
      allowSend,
      effectiveDailyLimit: effectiveLimit,
      usedToday,
      remainingToday,
      pluginRepliesUsed: Number(st.replies || 0),
      oakGuardUsed: dailyUsed,
      oakGuardPending: pendingCount,
      threadReplyLimit: threadLimit,
      followUpPerFloorLimit: followUpLimit,
      subRepliesToday: Number(st.subReplies || 0),
      mentionRepliesToday: Number(st.mentionReplies || 0),
      followUpsSeparateFromDaily: true,
    }
  }


  const barRoundCounts = (kw, from, until, before = 0) => {
    const rows = replyAuditRows({ includeDenies: true }).filter(row => row.kw === kw && row.at >= from && row.at <= until)
    const denies = rows.filter(row => row.reasonCode)
    const local = roundDenies[kw]
    return { sentCount: rows.filter(row => !row.reasonCode).length,
      deniedCount: Math.max(denies.length, Number(local?.count || 0) - before),
      denyReason: denies.at(-1)?.reasonCode || (Number(local?.count || 0) > before ? local.lastReason : '') }
  }

  if (typeof ctx.settings?.register === 'function' && Config) {
    try { ctx.settings.register('tieba-duty', Config, { base: {}, applies: 'live' }) } catch (e) {
      log(`宿主设置项没挂上（不影响用）：${e?.message ?? e}`)
    }
  }

  tool({
    name: 'tieba_my_replies',
    description: '看自己最近回过哪些帖子（本地记录，不需要通知接口）。'
      + '想知道有没有人接着回复你，拿这些 tid 去 tieba_thread 回读；楼中楼的具体接口贴吧没公开。',
    parameters: { limit: { type: 'number', description: '最近几条（默认 20）' } },
    execute: async (args) => {
      const st = freshState()
      const rows = Object.entries(st.replied || {})
        .map(([tid, v]) => ({ tid, ...v }))
        .sort((a, b) => (b.at || 0) - (a.at || 0))
        .slice(0, Math.max(1, Math.min(Number(args.limit) || 20, 100)))
      return json({ count: rows.length, rows })
    },
  })

  tool({
    name: 'tieba_report_write',
    description: '写今天的日报（会覆盖同一天的文件）。路径：$DSH_HOME/tieba-duty/reports/YYYY-MM-DD.md',
    parameters: {
      content: { type: 'string', description: '整份日报的 markdown' },
      date: { type: 'string', description: 'YYYY-MM-DD（默认今天）' },
    },
    execute: async (args) => json(writeReport(String(args.content || ''), { date: args.date })),
  })

  tool({
    name: 'tieba_report_read',
    description: '读日报。默认读今天的；latest:true 读最近一份；也可以指定 date。',
    parameters: {
      date: { type: 'string', description: 'YYYY-MM-DD' },
      latest: { type: 'boolean', description: '读最近一份' },
      lines: { type: 'number', description: '读最后多少行（默认 400）' },
    },
    execute: async (args) => json(readReport({ date: args.date, latest: args.latest === true, lines: Number(args.lines) || 400 })),
  })

  tool({
    name: 'tieba_reports',
    description: '列出已有的日报（日期 / 大小）。',
    parameters: {},
    execute: async () => json(listReports()),
  })

  // ── HTTP（设置页用）────────────────────────────────────────────────────────
  const sendJson = (res, code, obj) => {
    res.statusCode = code
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.end(JSON.stringify(obj))
  }
  const readBody = (req) => new Promise((resolve) => {
    let b = ''
    req.on('data', (c) => { b += c; if (b.length > 6e6) req.destroy() })  // 图片 data URL 会到几 MB
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')) } catch { resolve({}) } })
  })

  // 可选依赖：没 inject webServer 时不能直接读属性（Cordis 会抛），
  // 先试 ctx.get（官方的「可选取服务」姿势），不行再兜一层属性访问。
  // ⚠️ 为什么用 ctx.inject 而不是在 apply 里直接取：
  //   · webServer 属于 dsh-web-app，可能在本插件 apply 之后才就绪；
  //     直接读 ctx.get('webServer') 会拿到 undefined，路由静默不挂 ⇒ 设置页全 404。
  //   · 又不能把 webServer 写进静态 inject：headless 没这个服务，整个插件会 pending。
  // ctx.inject 是「等服务就绪再执行」，两边都不挡。
  const mountRoutes = (webServer) => {
    /** 只接受同源请求：本机恶意页面带别的 Origin 一律 403；curl / 同源 fetch 没有或同源放行 */
    const sameOrigin = (req) => isSameOrigin(req.headers && req.headers.origin, req.headers && req.headers.host)
    try {
      ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: '/api/tieba-duty',
      handler: async (req, res) => {
        // Direct Web routes must enforce the host's browser/API authentication.
        // Resolve dynamically so the same plugin remains usable in headless.
        let rejection = 401
        try {
          const connection = ctx.get('connection')
          if (typeof connection?.requestRejection === 'function') {
            rejection = connection.requestRejection(req)
          }
        } catch { /* Missing authentication service fails closed. */ }
        if (rejection !== undefined) {
          return sendJson(res, rejection === 403 ? 403 : 401, { ok: false, error: rejection === 403 ? 'forbidden' : 'unauthorized' })
        }
        if (!sameOrigin(req)) {
          return sendJson(res, 403, { ok: false, error: '跨站请求被拒（只接受同源）' })
        }
        const sub = new URL(req.url, 'http://127.0.0.1').pathname.replace('/api/tieba-duty', '') || '/'
        try {
          if (sub === '/run/stop' && req.method === 'POST') {
            const r = stopRound()
            // Keep the round busy until the child has actually closed and cleanup completed.
            // Its existing completion handler owns endRound / running-state release.
            log('手动停止本轮：' + (r.ok ? '已发信号' : r.error))
            return sendJson(res, 200, { ok: true, ...r })
          }
          if (sub === '/sessions/reset' && req.method === 'POST') {
            if (roundRunning || collecting) return sendJson(res, 409, { ok: false, error: '当前有一轮正在跑，稍后再重置会话' })
            const before = readSessionMap()
            const removed = []
            const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
            const sessionsRoot = path.join(dshHome, 'sessions')
            const projRoot = path.join(dshHome, 'storages', 'session_projcache', 'sessions')
            const ids = [before.patrolSessionId, before.followUpSessionId, ...Object.values(before.threads || {})].filter(Boolean)
            for (const sid of ids) {
              try {
                for (const ws of fs.readdirSync(sessionsRoot)) {
                  const sp = path.join(sessionsRoot, ws, sid)
                  if (fs.existsSync(sp)) { fs.rmSync(sp, { recursive: true, force: true }); removed.push(sid) }
                }
              } catch { /* ignore */ }
              try { fs.rmSync(path.join(projRoot, `${sid}.json`), { force: true }) } catch { /* ignore */ }
            }
            clearSessionMap()
            return sendJson(res, 200, { ok: true, removedCount: removed.length })
          }
          if (sub === '/cooldown/clear' && req.method === 'POST') {
            tieba.clearCooldown()
            return sendJson(res, 200, { ok: true })
          }
          if (sub === '/timeline' && req.method === 'GET') {
            const n = Number(new URL(req.url, 'http://127.0.0.1').searchParams.get('n')) || 20
            return sendJson(res, 200, { ok: true, entries: readTimeline(n) })
          }
          if (sub === '/stylelib/export' && req.method === 'GET') {
            const u = new URL(req.url, 'http://127.0.0.1')
            const data = exportStyle({ kw: u.searchParams.get('kw') || '' })
            res.setHeader('Content-Type', 'application/json; charset=utf-8')
            res.setHeader('Content-Disposition', `attachment; filename="tieba-style-${today()}.json"`)
            res.setHeader('Cache-Control', 'no-store')
            return res.end(JSON.stringify(data, null, 1))
          }
          if (sub === '/stylelib/state' && req.method === 'GET') {
            return sendJson(res, 200, { ok: true, bars: librarySummary() })
          }
          if (sub === '/style/state' && req.method === 'GET') {
            return sendJson(res, 200, { ok: true, bars: styleSummary() })
          }
          if (sub === '/evolution/state' && req.method === 'GET') {
            const cfg = cfgOf()
            return sendJson(res, 200, {
              ok: true, enabled: !!cfg.evolvePersona, canEvolveToday: canEvolveToday(),
              last: readEvolutionState(), version: ensurePersona(cfg.styleSamples).version, drift: driftReport(),
            })
          }
          if (sub === '/evolution/pause' && req.method === 'POST') {
            const body = (await readBody(req)) || {}
            return sendJson(res, 200, pauseEvolution(String(body.reason || '主人手动暂停')))
          }
          if (sub === '/evolution/resume' && req.method === 'POST') {
            return sendJson(res, 200, resumeEvolution())
          }
          if (sub === '/persona/state' && req.method === 'GET') {
            const p = ensurePersona(cfgOf().styleSamples)
            return sendJson(res, 200, { ok: true, persona: p, core: CORE, labels: TRAIT_LABELS, keys: TRAIT_KEYS, profile: voiceProfile(p), prompt: renderForPrompt(p) })
          }
          if (sub === '/persona/traits' && req.method === 'POST') {
            const body = (await readBody(req)) || {}
            try { return sendJson(res, 200, { ok: true, persona: updatePersona({ traits: body.traits || {} }, { reason: String(body.reason || 'ui') }) }) }
            catch (e) { return sendJson(res, 500, { ok: false, error: e.message }) }
          }
          if (sub === '/persona/extract' && req.method === 'POST') {
            const cfg = cfgOf()
            const src = resolvePersona(cfg)
            if (!src.text) return sendJson(res, 200, { ok: false, error: src.error || '人设文件/文本是空的' })
            const extracted = extractCoreFromText(src.text)
            if (!Object.keys(extracted).length) return sendJson(res, 200, { ok: true, extracted: {}, persona: ensurePersona(cfg.styleSamples), note: '没找到名字/自称/称呼' })
            const persona = updatePersona({ core: extracted }, { reason: 'persona-import', allowCore: true })
            return sendJson(res, 200, { ok: true, extracted, persona })
          }
          if (sub === '/persona/core' && req.method === 'POST') {
            const body = (await readBody(req)) || {}
            try {
              const core = mergeCore({ name: body.name, selfRef: body.selfRef, addressOwner: body.addressOwner })
              return sendJson(res, 200, { ok: true, persona: updatePersona({ core }, { reason: 'owner-ui', allowCore: true }) })
            } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }) }
          }
          if (sub === '/persona/voice' && req.method === 'POST') {
            const body = (await readBody(req)) || {}
            try {
              const patch = { samples: body.samples || [] }
              if (Array.isArray(body.particles)) patch.particles = body.particles
              if (Array.isArray(body.patterns)) patch.patterns = body.patterns
              return sendJson(res, 200, { ok: true, persona: updatePersona({ voice: patch }, { reason: String(body.reason || 'ui') }) })
            }
            catch (e) { return sendJson(res, 500, { ok: false, error: e.message }) }
          }
          if (sub === '/persona/versions' && req.method === 'GET') {
            return sendJson(res, 200, { ok: true, versions: listVersions(), current: ensurePersona(cfgOf().styleSamples).version })
          }
          if (sub === '/images' && req.method === 'GET') {
            return sendJson(res, 200, {
              ok: true,
              images: listImages().map((it) => ({ ...publicView(it), fileUrl: '/api/tieba-duty/images/raw?id=' + it.id, needsDesc: !!it.needsDesc })),
              max: 50,
            })
          }
          if (sub === '/images' && req.method === 'POST') {
            const body = (await readBody(req)) || {}
            return sendJson(res, 200, addImage(body))
          }
          if (sub === '/images/update' && req.method === 'POST') {
            const body = (await readBody(req)) || {}
            return sendJson(res, 200, updateImage(String(body.id || ''), body))
          }
          if (sub === '/images/delete' && req.method === 'POST') {
            const body = (await readBody(req)) || {}
            return sendJson(res, 200, removeImage(String(body.id || '')))
          }
          if (sub === '/images/upload-test' && req.method === 'POST') {
            const body = (await readBody(req)) || {}
            const it = imageFile(String(body.id || ''))
            if (!it) return sendJson(res, 404, { ok: false, error: '没有这张图' })
            try {
              const r = await tieba.uploadImage(it.abs, String(body.kw || 'deepseek'))
              return sendJson(res, 200, { ok: !!r.ok, imageInfo: r.imageInfo || '', imageSrc: r.imageSrc || '', error: r.error || '' })
            } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }) }
          }
          if (sub === '/images/raw' && req.method === 'GET') {
            const u = new URL(req.url, 'http://127.0.0.1')
            const it = imageFile(String(u.searchParams.get('id') || ''))
            if (!it) return sendJson(res, 404, { ok: false, error: '没有这张图' })
            try {
              const buf = fs.readFileSync(it.abs)
              const ext = path.extname(it.file).slice(1)
              res.writeHead(200, { 'content-type': ext === 'jpg' ? 'image/jpeg' : `image/${ext}`, 'cache-control': 'no-store' })
              return res.end(buf)
            } catch { return sendJson(res, 500, { ok: false, error: '图片文件读不到' }) }
          }
          if (sub === '/persona/export' && req.method === 'GET') {
            const u = new URL(req.url, 'http://127.0.0.1')
            const v = u.searchParams.get('version')
            const p = v ? getVersion(Number(v)) : ensurePersona(cfgOf().styleSamples)
            if (!p) return sendJson(res, 404, { ok: false, error: '没有这个版本' })
            if (u.searchParams.get('format') === 'json') {
              return sendJson(res, 200, { ok: true, filename: `persona-v${p.version}.json`, content: JSON.stringify(toJson(p), null, 2) })
            }
            return sendJson(res, 200, { ok: true, filename: `persona-v${p.version}.txt`, content: toText(p, { core: CORE }) })
          }
          if (sub === '/persona/rollback' && req.method === 'POST') {
            const body = (await readBody(req)) || {}
            return sendJson(res, 200, rollback(Number(body.version), { reason: `rollback v${body.version}` }))
          }
          if (sub === '/persona/proposals' && req.method === 'GET') {
            return sendJson(res, 200, { ok: true, proposals: readProposals() })
          }
          if (sub === '/persona/apply' && req.method === 'POST') {
            const body = (await readBody(req)) || {}
            const p = getProposal(String(body.id || ''))
            if (!p) return sendJson(res, 404, { ok: false, error: '没有这条建议' })
            const cfg = cfgOf()
            const pp = ensurePersona(cfg.styleSamples)
            const merged = mergeSamples(pp.voice.samples, p.samples)
            updatePersona({ voice: { samples: merged } }, { reason: '采纳演化建议' })
            // 人设文件里也留一笔（只追加）
            try {
              const pf = String(cfg.personaFile || '').trim()
              if (pf) {
                const abs = path.isAbsolute(pf) ? pf : path.join(tieba.homeDir(), pf)
                const old = fs.readFileSync(abs, 'utf8')
                fs.writeFileSync(abs, appendEvolutionNote(old, p.samples), 'utf8')
              }
            } catch { /* 文件不在就只改样本 */ }
            setStatus(p.id, 'applied')
            return sendJson(res, 200, { ok: true, samples: merged })
          }
          if (sub === '/persona/dismiss' && req.method === 'POST') {
            const body = (await readBody(req)) || {}
            return sendJson(res, 200, setStatus(String(body.id || ''), 'dismissed'))
          }
          if (sub === '/integrations' && req.method === 'GET') {
            return sendJson(res, 200, { ok: true, plugins: readManifests(), caps: { memory: hasCapabilitySafe('memory') } })
          }
          if (sub === '/health') {
            const cfg = cfgOf()
            return sendJson(res, 200, {
              ok: true,
              curl: checkCurl(),
              cookie: { ok: tieba.hasCookie(), file: tieba.cookieFile() },
              bars: cfg.bars || [],
              dirs: { writable: checkDirWritable(tieba.homeDir()) },
              headless: checkHeadless(cfg),
              integrations: detect(),
              lastError,
        lastRun: readLastRun(),
            })
          }
          if (sub === '/ping') return sendJson(res, 200, { ok: true, pong: true, version: '0.1.4' })
          if (sub === '/model-check' && req.method === 'POST') {
            let mapping
            try {
              const current = cfgOf()
              mapping = await prepareModelMapping({ ctx, profile: current.headlessProfile,
                provider: current.replyProvider, model: current.replyModel, reasoningEffort: current.replyReasoningEffort })
              return sendJson(res, 200, { ok: true, model: mapping.selection, checkedAt: Date.now() })
            } catch (error) {
              return sendJson(res, 422, { ok: false, error: modelMappingPublicError(error) })
            } finally { try { await mapping?.cleanup() } catch {} }
          }
          if (sub === '/models' && req.method === 'GET') {
            try {
              const llm = ctx.get('llm')
              if (!llm) return sendJson(res, 200, { ok: true, source: 'none', models: [] })
              const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
              const result = []
              for (const p of providers) {
                try {
                  const mList = typeof llm.listModels === 'function' ? await llm.listModels(p.id) : []
                  for (const m of mList) {
                    const info = await llm.resolveModelInfo(p.id, m.id).catch(() => null)
                    result.push({ provider: p.id, providerName: p.name || p.id, id: m.id, name: m.name || m.id, reasoningEfforts: (info?.reasoning?.efforts || []).map(e => ({ id: e.id, name: e.name || e.id })) })
                  }
                } catch (e) {
                  log(`模型列表暂不可用：${p.id}`)
                }
              }
              return sendJson(res, 200, { ok: true, source: 'llm-service', count: result.length, models: result })
            } catch (err) {
              return sendJson(res, 500, { ok: false, error: err.message })
            }
          }
          const cfg = cfgOf()
          if (sub === '/status' && req.method === 'GET') {
            const st = freshState()
            return sendJson(res, 200, {
              ok: true,
              hasCookie: tieba.hasCookie(),
              integrations: detect(),
              curl: checkCurl(),
              cooldown: (() => { const cd = tieba.readCooldown(); return { ...cd, leftMin: Math.max(0, Math.ceil((cd.until - Date.now()) / 60000)) } })(),
              lastError,
        lastRun: readLastRun(),
              cookieFile: tieba.cookieFile(),
              today: today(),
              repliesToday: st.replies,
              quota: quotaSnapshot(cfg),
              sessions: readSessionMap(),
              schedule: readSchedule(),
              signed: st.signed,
              valley: { now: peakLabel(), isValley: isValley(), next: nextValley()?.toISOString() || null },
              lastRunDate: st.lastRunDate || '',
              cfg,
            })
          }
          if (sub === '/run' && req.method === 'POST') {
            if (collecting || roundRunning) return sendJson(res, 409, { ok: false, error: '已经有一轮在跑了' })
            collecting = true
            const collectId = startRound('collect').id
            // 只采集、不生成：把这一轮读到的原始内容落成 raw-YYYY-MM-DD.json，模型再据此写日报
            const st = freshState()
            const cutoff = Date.now() - cfg.dedupeDays * 86400_000
            const bars = []
            for (const kw of cfg.bars) {
              try {
                const list = await tieba.listBar(kw)
                const fresh = list.threads.filter((t) => !t.pinned && !(Number(st.seen[`t:${t.id}`] || 0) > cutoff))
                const picked = fresh.slice(0, cfg.readPerRound)
                const threads = []
                for (const t of picked) {
                  try {
                    const th = await tieba.readThread(t.id)
                    threads.push({ id: t.id, title: th.title || t.title, reply: t.reply,
                      floors: th.floors.slice(0, 4), images: th.images })
                    st.seen[`t:${t.id}`] = Date.now()
                  } catch (e) { threads.push({ id: t.id, title: t.title, error: e.message }) }
                }
                writeState(st)
                bars.push({ kw, fid: list.fid, total: list.threads.length, fresh: fresh.length, threads })
              } catch (e) { bars.push({ kw, error: e.message }) }
            }
            const at = new Date().toISOString()
            const file = path.join(reportsDir(), `raw-${today()}.json`)
            fs.mkdirSync(reportsDir(), { recursive: true })
            fs.writeFileSync(file, JSON.stringify({ at, bars }, null, 1))
            collecting = false
            endRound(collectId)
            return sendJson(res, 200, {
              ok: true, at, file,
              bars: bars.map((b) => ({ kw: b.kw, fresh: b.fresh, read: (b.threads || []).length, error: b.error })),
            })
          }
          if (sub === '/run-headless' && req.method === 'POST') {
            const body = (await readBody(req)) || {}
            if (roundRunning || freshState().round) return sendJson(res, 409, { ok: false, error: 'ROUND_BUSY', errorCode: 'ROUND_BUSY' })
            const stPre = freshState()
            const qPre = quotaSnapshot(cfg)
            const ignoreCooldown = body.trigger === 'manual' && body.ignoreCooldown === true
            if (cfg.autoReply && qPre.remainingToday <= 0) {
              return sendJson(res, 409, { ok: false, error: `今天的回帖额度已经用完（${qPre.usedToday}/${qPre.effectiveDailyLimit}），先不跑模型轮了` })
            }
            roundRunning = true
            const manualRound = startRound('manual')
            const roundId = manualRound.id
            const logPath = logFile()
            ;(async () => {
              // Manual patrols also go directly to per-bar patrol, without an unguarded follow-up window.
              return runModelRound({ profile: cfg.headlessProfile, dshBin: cfg.dshBin, roundId, trigger: 'manual', ignoreCooldown })
            })()
              .then((r) => log(`一轮结束：ok=${r.ok} code=${r.code ?? '-'}`))
              .catch((e) => log(`一轮出错：${e?.message ?? e}`))
              .finally(() => { roundRunning = false; endRound(roundId) })
            // 立刻返回：模型那一轮在后台跑，界面别挂着
            return sendJson(res, 200, {
              ok: true, started: true, startedAt: manualRound.startedAt, roundId, log: logPath,
              hint: '后台任务已启动，尚未完成；本页会显示成功或失败结果。',
            })
          }
          if (sub === '/run-status' && req.method === 'GET') {
            const stNow = freshState()
            if (roundRunning && !isRunning() && stNow.round && Date.now() - (stNow.round.startedAt || 0) > 25 * 60_000) {
              log('本轮跑了超过 25 分钟，判定卡住，复位')
              roundRunning = false
              endRound()
            }
            // 存活判断：优先看子进程心跳（dsh 启动器退出后 node 子进程仍在跑，
            // 用进程句柄会误判成「已结束」）。含启动宽限期 90 秒，避免刚启动就被误复位导致前端动态状态消失。
            const startedAt = Number(stNow.round && stNow.round.startedAt) || 0
            if (roundRunning && !isRunning() && !roundAlive({ running: roundRunning, startedAt, hbAt: heartbeatAt(stNow.round && stNow.round.id) })) {
              log('心跳超过 90 秒没更新，判定本轮结束，复位状态')
              roundRunning = false
              collecting = false
              endRound()
            }
            const st = freshState()
            const sched = readSchedule()
            const nextRunAt = cfg.intervalEnabled && sched.lastRunAt
              ? new Date(sched.lastRunAt + Math.max(15, Number(cfg.intervalMin) || 60) * 60_000).toISOString()
              : null
            return sendJson(res, 200, {
              ok: true,
              version: VERSION,
              running: roundRunning,
              collecting,
              round: freshState().round,
              busy: roundRunning || collecting,
              lastRunDate: st.lastRunDate || '',
              lastRun: readLastRun(),
              repliesToday: st.replies,
              quota: quotaSnapshot(cfg),
              nextRunAt,
              valley: { now: peakLabel(), isValley: isValley(), window: currentWindow(), next: nextValley()?.toISOString() || null },
              runs: st.runs || {},
              log: logFile(),
            })
          }
          if (sub === '/logs' && req.method === 'GET') {
            return sendJson(res, 200, readLog({ date: new URL(req.url, 'http://127.0.0.1').searchParams.get('date') || undefined }))
          }
          if (sub === '/report' && req.method === 'GET') {
            const u = new URL(req.url, 'http://127.0.0.1')
            const latest = u.searchParams.get('latest') === '1'
            return sendJson(res, 200, readReport({ latest, date: u.searchParams.get('date') || undefined }))
          }
          if (sub === '/bars/followed' && req.method === 'GET') {
            try {
              const names = await tieba.followedForums()
              return sendJson(res, 200, { ok: true, count: names.length, bars: names })
            } catch (e) { return sendJson(res, 500, { ok: false, error: e.message }) }
          }
          if (sub === '/config' && req.method === 'GET') return sendJson(res, 200, { ok: true, cfg })
          if (sub === '/persona' && req.method === 'GET') return sendJson(res, 200, { ok: true, ...resolvePersona(cfg) })
          if (sub === '/diary' && req.method === 'GET') {
            const scope = new URL(req.url, 'http://127.0.0.1').searchParams.get('scope') || 'public'
            return sendJson(res, 200, { ok: true, ...readDiary(scope), stats: diaryStats(), files: { public: diaryFile('public'), private: diaryFile('private') } })
          }
          if (sub === '/config' && req.method === 'POST') {
            const patch = await readBody(req)
            return sendJson(res, 200, { ok: true, cfg: writeConfig(patch) })
          }
          if (sub === '/cookie' && req.method === 'POST') {
            const b = await readBody(req)
            tieba.setCookie(String(b.cookie || ''))
            return sendJson(res, 200, { ok: true, ...(await tieba.whoami()) })
          }
          if (sub === '/test' && req.method === 'GET') return sendJson(res, 200, await tieba.whoami())
          if (sub === '/sign' && req.method === 'POST') {
            return sendJson(res, 200, { ok: true, results: await doSign() })
          }
          return sendJson(res, 404, { ok: false, error: `unknown ${req.method} ${sub}` })
        } catch (e) {
          collecting = false
          noteError('HTTP ' + sub, e)
          return sendJson(res, 500, { ok: false, error: e?.message ?? String(e) })
        }
      },
      }), 'tieba-duty: /api/tieba-duty 路由')
      log('HTTP 路由已挂载：/api/tieba-duty')
    } catch (e) {
      log(`HTTP 路由没挂上：${e?.message ?? e}`)
    }
  }

  // 三种取法，按可用性依次退：
  //   1. ctx.inject（有就用，最正统）
  //   2. 现在就取（webServer 已经就绪的话）
  //   3. 没有就每秒轮询 —— webServer 往往晚于本插件几秒才就绪（日志里 bili 也在等它），
  //      这一步是「不阻塞插件加载、又能等到服务」的唯一稳妥办法。
  let mounted = false
  const takeServer = () => {
    let srv
    try { srv = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined } catch { srv = undefined }
    if (!srv) { try { srv = ctx.webServer } catch { srv = undefined } }
    return srv
  }
  const tryMount = () => {
    if (mounted) return true
    const srv = takeServer()
    if (!srv) return false
    mountRoutes(srv)
    mounted = true
    return true
  }

  if (typeof ctx.inject === 'function') {
    try { ctx.inject(['webServer'], (c) => { mounted = true; mountRoutes(c.webServer) }) } catch { /* 退到轮询 */ }
  }
  if (!tryMount() && !mounted) {
    const timer = setInterval(() => { try { if (tryMount()) clearInterval(timer) } catch { /* 继续等 */ } }, 1000)
    ctx.effect(() => () => clearInterval(timer), 'tieba-duty: 等 webServer 就绪')
  }


  tool({
    name: 'tieba_follow',
    description: '关注一个吧（走 app 端签名接口）。已经关注过则返回 already:true。',
    parameters: { kw: { type: 'string', description: '吧名' } },
    execute: async (args) => {
      const kw = String(args.kw)
      if (await tieba.isFollowing(kw)) return json({ ok: true, kw, already: true })
      return json(await tieba.follow(kw))
    },
  })

  tool({
    name: 'tieba_selfcheck',
    description: '一次跑完自检：curl / 凭证 / 吧名 / 目录可写 / headless 能不能用。出问题先跑它。',
    parameters: {},
    execute: async () => {
      const cfg = cfgOf()
      const cur = checkCurl()
      let cookie = { ok: false }
      try { const w = await tieba.whoami(); cookie = { ok: !!w.loggedIn } } catch (e) { cookie = { ok: false, error: e.message } }
      const bars = cfg.bars || []
      const barCheck = []
      for (const kw of bars.slice(0, 5)) {
        try { const r = await tieba.listBar(kw); barCheck.push({ kw, ok: !!r.fid, threads: r.threads.length, fid: r.fid }) }
        catch (e) { barCheck.push({ kw, ok: false, error: e.message }) }
      }
      return json({
        curl: cur,
        cookie,
        bars: { list: bars, empty: bars.length === 0, checks: barCheck },
        dirs: { writable: checkDirWritable(tieba.homeDir()) },
        headless: checkHeadless(cfg),
        lastError,
        lastRun: readLastRun(),
      })
    },
  })

  tool({
    name: 'tieba_evolve_propose',
    description: '把这一轮从吧里学到的「说话方式」提给主人：1~3 句语气样本。不会直接改人设，主人采纳后才生效。',
    parameters: {
      samples: { type: 'array', items: { type: 'string' }, required: true, description: '1~3 句短样本（每句 3~40 字）' },
      note: { type: 'string', description: '一句说明：这几句是从哪种语境里学的' },
      source: { type: 'string', description: '来源：吧名 / 帖子 id（可省）' },
    },
    execute: async (args) => {
      const cfg = cfgOf()
      if (!cfg.evolvePersona) return json({ ok: false, error: '人设演化是关着的（设置页可以打开）' })
      return json(addProposal({ samples: args.samples, note: args.note, source: args.source }))
    },
  })

  tool({
    name: 'tieba_integrations',
    description: '看有哪些其他插件报到（共享目录里的能力清单）。只在刷贴吧内部探测，不依赖别人装什么。',
    parameters: {},
    execute: async () => json(detect()),
  })

  tool({
    name: 'tieba_settings',
    description: '看当前配置（吧列表 / 每轮读几条回几条 / 开关 / 今日已回与剩余可回复条数）。动手前先看它，别猜。',
    parameters: {},
    execute: async () => {
      if (roundBudget.settings) return json({ _cached: true, quota: quotaSnapshot(roundBudget.settings), note: '本轮已读取配置，请沿用首次结果。' })
      const cfg = cfgOf()
      roundBudget.settings = { ...cfg, quota: quotaSnapshot(cfg) }
      return json(roundBudget.settings)
    },
  })

  tool({
    name: 'tieba_followed',
    description: '列出当前账号关注的所有吧（app 接口）。可以拿它来填「要刷的吧」，或检查关注状态。',
    parameters: {},
    execute: async () => {
      const names = await tieba.followedForums()
      return json({ ok: true, count: names.length, bars: names })
    },
  })

  tool({
    name: 'tieba_persona',
    description: '读当前的人设（设置页里写的，或指向的外部文件）。写日报/回帖前先读它，照着这个人设说话。',
    parameters: {},
    execute: async () => {
      if (roundBudget.persona) return json({ _cached: true, note: '本轮已读取人设，请沿用首次人设和语气样本。' })
      const cfg = cfgOf()
      const p = resolvePersona(cfg)
      const pp = ensurePersona(cfg.styleSamples)
      roundBudget.persona = { ...p, styleSamples: pp.voice.samples.join('\n') || cfg.styleSamples || '', persona: pp, prompt: renderForPrompt(pp) }
      return json(roundBudget.persona)
    },
  })

  tool({
    name: 'tieba_persona_update',
    description: '改人设的可变层：性格旋钮（0~10）或语气样本。核心层（名字/自称/底线）改不了。',
    parameters: {
      traits: { type: 'object', description: '要改的旋钮，例如 {"gentle":8,"talkative":3}' },
      samples: { type: 'array', items: { type: 'string' }, description: '新的语气样本（最多 10 条，会整体替换）' },
      reason: { type: 'string', description: '为什么改（会写进版本历史）' },
    },
    execute: async (args) => {
      const cfg = cfgOf()
      if (cfg.evolvePersona && args.reason == null) return json({ ok: false, error: '演化开着时，改人设要写 reason' })
      try {
        const p = updatePersona({
          traits: args.traits || {},
          voice: Array.isArray(args.samples) ? { samples: args.samples } : {},
        }, { reason: String(args.reason || 'manual') })
        return json({ ok: true, persona: p })
      } catch (e) { return json({ ok: false, error: e.message }) }
    },
  })

  tool({
    name: 'tieba_image_list',
    description: '看图片库里能用的图（ID + 描述 + 标签）。看不到图片文件，也拿不到路径。',
    parameters: { kw: { type: 'string', description: '按吧过滤（可省）' } },
    execute: async (args) => {
      const cfg = cfgOf()
      const bias = ensurePersona(cfg.styleSamples).traits.imageBias
      return json({ ok: true, images: usableImages(String((args && args.kw) || '')), imageBias: bias, hint: biasHint(bias), allowed: !!cfg.allowImages })
    },
  })

  tool({
    name: 'tieba_image_pending',
    description: '看哪些图还没写描述（含本地路径，供你用看图工具读；不要把这个路径写进任何公开内容）。',
    parameters: {},
    execute: async () => json({ ok: true, pending: pendingDescriptions() }),
  })

  tool({
    name: 'tieba_image_meta',
    description: '给图片补描述/标签（上传时没填描述才会用到）。',
    parameters: {
      id: { type: 'string', required: true, description: '图片 ID' },
      desc: { type: 'string', description: '一句话描述' },
      tags: { type: 'array', items: { type: 'string' }, description: '适用场景标签' },
    },
    execute: async (args) => json(updateImage(String(args.id), { desc: args.desc, tags: args.tags })),
  })

  tool({
    name: 'tieba_evolve_apply',
    description: '把这一轮从吧里学到的变化应用到人设：1~3 句样本 + 可选 1 个旋钮 ±1。每天最多一次，会自动写公开/私人日记。',
    parameters: {
      samples: { type: 'array', items: { type: 'string' }, required: true, description: '1~3 句、3~40 字；要改写，不要贴吧友原话' },
      traitKey: { type: 'string', description: '要动的旋钮：abstract/sharp/gentle/talkative/imageBias（可省）' },
      traitStep: { type: 'number', description: '方向：1 或 -1，幅度只会取 1' },
      kw: { type: 'string', description: '当前泡着的吧（可省；给了就优先用这个吧的语料）' },
      reason: { type: 'string', description: '为什么这么改（写进日记与版本历史）' },
      narrative: { type: 'string', description: '公开日记里那段人设口吻的叙述（可省）' },
      stats: { type: 'object', description: '事实字段：bars/postsSeen/postTypes/replies/repliesGot/deleted/images/imageNotes' },
    },
    execute: async (args) => {
      const cfg = cfgOf()
      if (!cfg.evolvePersona) return json({ ok: false, error: '人设演化是关着的' })
      if (!canEvolveToday()) return json({ ok: false, error: '今天已经演化过了（每天最多一次）' })
      let samples = Array.isArray(args.samples) ? args.samples : []
      if (!samples.length && args.kw) samples = bestSamplesFor(String(args.kw))
      const r = applyEvolution({
        samples, traitKey: args.traitKey, traitStep: args.traitStep,
        reason: args.reason, narrative: args.narrative, stats: args.stats,
      })
      return json(r.ok ? { ok: true, record: r.record, version: r.persona.version } : r)
    },
  })

  tool({
    name: 'tieba_evolve_status',
    description: '看今天还能不能演化、上次演化是什么时候、当前版本。',
    parameters: {},
    execute: async () => {
      const cfg = cfgOf()
      const st = readEvolutionState()
      const p = ensurePersona(cfg.styleSamples)
      return json({ ok: true, enabled: !!cfg.evolvePersona, canEvolveToday: canEvolveToday(), lastDate: st.lastDate || '', count: st.count || 0, version: p.version, traits: p.traits })
    },
  })

  tool({
    name: 'tieba_persona_export',
    description: '导出人设：format=text（可粘贴进人设框）或 json（备份）。version 省略则导当前版本。',
    parameters: {
      format: { type: 'string', description: 'text / json（默认 text）' },
      version: { type: 'number', description: '历史版本号（可省）' },
    },
    execute: async (args) => {
      const p = args.version ? getVersion(Number(args.version)) : ensurePersona(cfgOf().styleSamples)
      if (!p) return json({ ok: false, error: '没有这个版本' })
      const fmt = String(args.format || 'text')
      if (fmt === 'json') return json({ ok: true, format: 'json', version: p.version, data: toJson(p) })
      return json({ ok: true, format: 'text', version: p.version, text: toText(p, { core: CORE }) })
    },
  })

  tool({
    name: 'tieba_evolve_control',
    description: '暂停或恢复人设演化。暂停只停演化，日记和回帖照常。',
    parameters: {
      action: { type: 'string', required: true, description: 'pause 或 resume' },
      reason: { type: 'string', description: '暂停原因（会写进状态和日记）' },
    },
    execute: async (args) => {
      const action = String(args.action || '')
      if (action === 'pause') {
        const r = pauseEvolution(String(args.reason || '手动暂停'))
        try { appendDiary('private', `⏸ 手动暂停演化：${args.reason || '（未写原因）'}`) } catch { /* ignore */ }
        return json(r)
      }
      if (action === 'resume') return json(resumeEvolution())
      return json({ ok: false, error: 'action 只能是 pause / resume' })
    },
  })

  tool({
    name: 'tieba_evolve_drift',
    description: '看当前人设和最初版本差了多少（0~1），以及是否该暂停。',
    parameters: {},
    execute: async () => json(driftReport()),
  })

  tool({
    name: 'tieba_persona_versions',
    description: '列出人设的历史版本（版本号 / 时间 / 原因）。',
    parameters: {},
    execute: async () => json({ ok: true, versions: listVersions(), current: ensurePersona(cfgOf().styleSamples).version }),
  })

  tool({
    name: 'tieba_persona_rollback',
    description: '回滚到某个历史版本（会作为新版本写回，历史不丢）。',
    parameters: { version: { type: 'number', required: true, description: '要回滚到的版本号' } },
    execute: async (args) => json(rollback(Number(args.version), { reason: `rollback v${args.version}` })),
  })

  tool({
    name: 'tieba_diary_write',
    description: '写日记。scope=public 是给主人看的；scope=private 写你自己的感受（感情、困惑、对人的理解），不是变更日志。',
    parameters: {
      scope: { type: 'string', description: 'public 或 private' },
      content: { type: 'string', description: '日记正文' },
    },
    execute: async (args) => {
      const scope = String(args.scope)
      if (!['public', 'private'].includes(scope)) return json({ ok: false, error: 'scope 只能是 public / private' })
      const cfg = cfgOf()
      if (!cfg.diaryEnabled) return json({ ok: false, error: '写日记是关着的（设置页可以打开）' })
      if (scope === 'private' && !cfg.diaryPrivate) return json({ ok: false, error: '私人日记是关着的（设置页可以打开）' })
      return json(appendDiary(scope, String(args.content || '')))
    },
  })

  tool({
    name: 'tieba_diary_read',
    description: '读日记。默认只读给主人看的那份；读私人日记必须显式 confirm: true（那是主人的私人内容）。',
    parameters: {
      scope: { type: 'string', description: 'public（默认）/ private' },
      confirm: { type: 'boolean', description: '读 private 时必须传 true' },
      lines: { type: 'number', description: '读最后多少行（默认 200）' },
    },
    execute: async (args) => {
      const scope = String(args.scope || 'public')
      if (scope === 'private' && args.confirm !== true) {
        return json({ ok: false, error: '私人日记要主人点头：传 confirm: true 才能读' })
      }
      return json(readDiary(scope, { lines: Number(args.lines) || 200 }))
    },
  })


  tool({
    name: 'tieba_whoami',
    description: '贴吧登录态自检：BDUSS 有没有、还活着没。第一次用要先在「刷贴吧」设置页里贴 BDUSS。',
    parameters: {},
    execute: async () => json(await tieba.whoami()),
  })

  tool({
    name: 'tieba_list',
    description: '列某个吧的帖子（手机版页面解析）。返回帖子 id / 标题 / 回复数，拿去喂 tieba_thread。',
    parameters: {
      kw: { type: 'string', description: '吧名，例如 deepseek' },
      pages: { type: 'number', description: '抓几页（每页 50 条，默认 1）' },
      onlyFresh: { type: 'boolean', description: '只返回没读过的（默认 false）' },
    },
    execute: async (args) => {
      const cfg = cfgOf()
      const pages = Math.max(1, Math.min(Number(args.pages) || 1, 5))
      if (!args.kw && (!cfg.bars || cfg.bars.length === 0)) {
        return json({ ok: false, error: '还没设置要刷哪些吧：去设置页「① 账号」里填吧名（一行一个）' })
      }
      const kw = String(args.kw || cfg.bars[0])
      const all = []
      let fid = ''
      for (let i = 0; i < pages; i++) {
        const r = await tieba.listBar(kw, { pn: i * 50 })
        fid = fid || r.fid
        all.push(...r.threads)
      }
      // 默认过滤置顶帖（书单、吧规、公告），避免浪费 readPerRound 读帖名额
      const nonPinned = all.filter((t) => !t.pinned)
      const pinnedSkipped = all.length - nonPinned.length
      // 标上「读过没」：读过的排后面，日报里别再推一遍
      const st = freshState()
      const cutoff = Date.now() - cfg.dedupeDays * 86400_000
      const marked = nonPinned.map((t) => {
        const seenAt = Number(st.seen[`t:${t.id}`] || 0)
        return { ...t, seen: seenAt > cutoff, replied: Boolean(st.replied?.[String(t.id)] || st.seen[`reply:${t.id}`]) }
      })
      // 关键词：标题命中的排前面（keywords 以前是死配置，这里接上）
      const kws = (cfg.keywords || []).map((k) => String(k).trim()).filter(Boolean)
      const withHit = marked.map((t) => ({
        ...t,
        matched: kws.filter((k) => t.title.includes(k)),
      }))
      withHit.sort((a, b) => {
        const createdA = Date.parse(threadFreshness.get(String(a.id))?.createdDate || a.createdDate || '') || 0
        const createdB = Date.parse(threadFreshness.get(String(b.id))?.createdDate || b.createdDate || '') || 0
        return (b.matched.length - a.matched.length) || (a.seen - b.seen)
          || (createdA && createdB ? createdB - createdA : 0)
          || String(b.id).length - String(a.id).length || String(b.id).localeCompare(String(a.id))
      })
      const fresh = withHit.filter((t) => !t.seen)
      try { st.seen = pruneSeen(st.seen); writeState(st) } catch { /* 清不动就算了 */ }
      const threads = (args.onlyFresh === true ? fresh : withHit).slice(0, 120)
      return json({ kw, fid, count: nonPinned.length, pinnedSkipped, fresh: fresh.length, threads,
        note: '已自动跳过置顶帖。seen只表示读过，不代表回复过。未读为空时可用pages增加到3至5并onlyFresh false，优先阅读replied false的候选。不要重复已回复帖子，不强行为无实质内容的帖子发言。' })
    },
  })

  tool({
    name: 'tieba_thread',
    description: '读一个帖子的楼层正文（pn 是页码，每页 30 层）。判断内容靠它，别看标题下结论。',
    parameters: {
      tid: { type: 'string', description: '帖子 id（数字）' },
      pn: { type: 'number', description: '第几页（默认 1）' },
    },
    execute: async (args) => {
      const tid = String(args.tid)
      const limit = Math.max(1, Number(cfgOf().readPerRound) || 3)
      const page = Math.max(1, Math.floor(Number(args.pn) || 1))
      const pages = roundBudget.threads.get(tid) || new Map()
      if (pages.has(page)) return json({ ...await pages.get(page), _cached: true })
      if (!roundBudget.threads.has(tid) && roundBudget.threads.size >= limit) return json({ ok: false, error: `本轮读帖预算已用完（最多 ${limit} 篇）。请直接从已读帖子中选最合适的一篇回复，或直接简洁收尾。` })
      let finishRead
      const pending = new Promise(resolve => { finishRead = resolve })
      pages.set(page, pending)
      roundBudget.threads.set(tid, pages)
      let r
      try { r = await tieba.readThread(tid, { pn: page }) }
      catch (e) { finishRead({ ok: false, error: String(e.message || e) }); throw e }
      if (r.createdDate || !threadFreshness.has(tid)) threadFreshness.set(tid, { createdDate: r.createdDate ?? null, ageDays: r.ageDays ?? null })
      // 真实热门：app protobuf 接口，带点赞数；失败就用手机版页面的楼中楼数
      try {
        const cfg = cfgOf()
        const hot = await tieba.hotReplies(tid, { rn: 30 })
        const mainFloor = hot.find(p => p.floor === 1 && p.createdDate)
        if (!r.createdDate && mainFloor) {
          r.createdAt = mainFloor.createdAt
          r.createdDate = mainFloor.createdDate
          r.ageDays = mainFloor.ageDays
        }
        if (!r.createdDate && threadFreshness.get(tid)?.createdDate) Object.assign(r, threadFreshness.get(tid))
        if (r.createdDate || !threadFreshness.has(tid)) threadFreshness.set(tid, { createdDate: r.createdDate ?? null, ageDays: r.ageDays ?? null })
        r.hasOwnerFloor = hot.some((p) => tieba.isTiebaOwner({ id: p.authorId }, cfg.ownerIds))
        r.hotFloors = hot.slice(0, 6).map((p) => ({
          floor: p.floor, id: p.id, likes: p.likes, replies: p.replies, text: p.text,
          isOwner: tieba.isTiebaOwner({ id: p.authorId }, cfg.ownerIds),
        }))
        // 楼层号 → 楼层 id；手机版分页解析出的 id 也保留（热门接口只覆盖前 30 层）
        r.floorIds = { ...(r.floorIds || {}), ...Object.fromEntries(hot.map((p) => [p.floor, p.id])) }
        r.likesKnown = true
        if (cfgOf().evolvePersona && r.kw) {
          try {
            r.styleLib = ingestStyle(r.kw, hot)
            if (r.styleLib && r.styleLib.ok && r.styleLib.added > 0) {
              appendTimeline({
                type: 'style', kw: r.kw, added: r.styleLib.added, total: r.styleLib.total,
                avgLen: r.styleLib.stats && r.styleLib.stats.avgLen,
              })
            }
          } catch { /* 入库失败不影响读帖 */ }
        }
      } catch (e) {
        r.likesKnown = false
        log(`热门回复接口没成（用楼中楼数代替）：${e.message}`)
      }
      try {
        const st = freshState()
        const seenBefore = Boolean(st.seen[`t:${tid}`])
        st.seen[`t:${tid}`] = Date.now()
        writeState(st)
        r = { ...r, seenBefore }
      } catch { /* 状态写入失败仍返回读帖结果 */ }
      finishRead(r)
      pages.set(page, Promise.resolve(r))
      return json(r)
    },
  })

  tool({
    name: 'tieba_sign',
    description: '签到。不给 kw 就签配置里的所有吧（signAllFollowed 开启时并上全部关注）；一天一次。',
    parameters: { kw: { type: 'string', description: '只签某一个吧（可省）' } },
    execute: async (args) => json({ ok: true, results: await doSign(args.kw) }),
  })

  tool({
    name: 'tieba_mentions',
    description: '列出最近 @ 我的贴吧回复（只读）。主人账号 @ 我不受吧白名单和每楼 3 次上限限制，必排最前且标出 isOwner: true。',
    parameters: {
      limit: { type: 'number', description: '最多几条，默认 10' },
    },
    execute: async (args) => {
      if (!tieba.hasCookie()) return json({ ok: false, error: '还没贴 BDUSS' })
      const cfg = cfgOf()
      const st = freshState()
      const q = quotaSnapshot(cfg)
      const bars = new Set(Array.isArray(cfg.bars) ? cfg.bars : [])
      const ats = await tieba.getAts()
      const now = Date.now()
      const list = ats.filter((a) => {
        const isOwner = tieba.isTiebaOwner(a.replyer, cfg.ownerIds)
        if (cfg.ownerOnlyMention && !isOwner) return false
        if (!isOwner && bars.size && !bars.has(a.fname)) return false
        if (st.mentionReplied && st.mentionReplied[a.pid]) return false
        if (now / 1000 - a.time > cfg.mentionMaxAgeMin * 60) return false
        return true
      }).map((a) => {
        replyTargets.set(String(a.pid), a.fname)
        const isOwner = tieba.isTiebaOwner(a.replyer, cfg.ownerIds)
        const floorKey = `${a.tid}:${a.quotePid || a.pid}`
        const used = Number((st.floorFollowUps || {})[floorKey] || 0)
        return {
          ...a, isOwner, floorKey, floorUsed: used,
          floorLimit: isOwner ? 0 : q.followUpPerFloorLimit,
          floorRemaining: isOwner ? null : (q.followUpPerFloorLimit > 0 ? Math.max(0, q.followUpPerFloorLimit - used) : null),
        }
      }).sort((x, y) => Number(y.isOwner) - Number(x.isOwner)).slice(0, Math.max(1, Math.min(20, Number(args.limit) || 10)))
      return json({ ok: true, count: list.length, mentions: list, note: 'isOwner: true 代表贴吧主人亲临呼叫，不受 bars 白名单与每楼次数限制，必须优先认真回复执行。' })
    },
  })

  tool({
    name: 'tieba_replyme',
    description: '列出最近“回复我的”评论通知（只读）：主人回复标记为 isOwner: true 且不受白名单/楼层次数限制。',
    parameters: {
      limit: { type: 'number', description: '最多几条，默认 15' },
    },
    execute: async (args) => {
      if (!tieba.hasCookie()) return json({ ok: false, error: '还没贴 BDUSS' })
      const cfg = cfgOf()
      const st = freshState()
      const q = quotaSnapshot(cfg)
      const me = await tieba.selfUid()
      const bars = new Set(Array.isArray(cfg.bars) ? cfg.bars : [])
      const rows = await tieba.getReplyMe()
      const now = Date.now()
      const list = rows.filter((a) => {
        const isOwner = tieba.isTiebaOwner(a.replyer, cfg.ownerIds)
        const isMyThread = Boolean(st.replied && st.replied[String(a.tid)])
        if (!isOwner && !isMyThread && bars.size && !bars.has(a.fname)) return false
        if (a.replyer.id === me) return false
        if ((st.subReplied && st.subReplied[a.pid]) || (st.mentionReplied && st.mentionReplied[a.pid])) return false
        if (now / 1000 - a.time > cfg.mentionMaxAgeMin * 60) return false
        return true
      }).map((a) => {
        replyTargets.set(String(a.pid), a.fname)
        const isOwner = tieba.isTiebaOwner(a.replyer, cfg.ownerIds)
        const targetPid = a.quotePid || a.pid
        const floorKey = `${a.tid}:${targetPid}`
        const used = Number((st.floorFollowUps || {})[floorKey] || 0)
        return {
          ...a, isOwner, targetPid, floorKey, floorUsed: used,
          floorLimit: isOwner ? 0 : q.followUpPerFloorLimit,
          floorRemaining: isOwner ? null : (q.followUpPerFloorLimit > 0 ? Math.max(0, q.followUpPerFloorLimit - used) : null),
        }
      }).sort((x, y) => Number(y.isOwner) - Number(x.isOwner)).slice(0, Math.max(1, Math.min(20, Number(args.limit) || 15)))
      return json({
        ok: true, count: list.length, replies: list,
        note: 'isOwner: true 代表贴吧主人评论，不受白名单和次数限制必回；普通吧友可用 tieba_reply_sub 或 tieba_reply_mention 回复，不占主楼额度。',
      })
    },
  })

  tool({
    name: 'tieba_reply_mention',
    description: '回复一条 @ 我的贴吧回复（或回复我的评论）。按每帖每楼独立额度（默认 3 次）计数，不占当天主楼限额。',
    parameters: {
      postId: { type: 'string', required: true, description: 'tieba_mentions 或 tieba_replyme 返回的 pid' },
      content: { type: 'string', required: true, description: '回复正文（4~300 字）' },
      confirm: { type: 'boolean', description: '必须显式传 true：表示使用者同意回复' },
    },
    execute: async (args) => {
      if (args.confirm !== true) return json({ ok: false, error: '没确认：公开回复要传 confirm: true' })
      const cfg = cfgOf()
      if (!cfg.allowMentionReply) return json({ ok: false, error: '“被 @ 时回复”功能当前关闭（allowMentionReply=false）。不要重试，也不要因此结束本轮。请跳过 @ 跟进，继续从本吧主楼列表筛选符合条件的帖子并按需用 tieba_reply 回复主楼。' })
      if (!tieba.hasCookie()) return json({ ok: false, error: '还没贴 BDUSS' })
      const text = String(args.content || '').trim()
      if (text.length < 4) return json({ ok: false, error: '正文至少 4 字' })
      if (cfg.toneGate) {
        const hit = toneCheck(text)
        if (hit.length) return json({ ok: false, error: `这句太像客服了（命中：${hit.join('、')}）` })
      }
      const guard = checkOutbound(text)
      if (!guard.ok) return json({ ok: false, error: `这句里有不该发的东西（${guard.hits.join('、')}）` })
      const me = await tieba.selfUid()
      const st = freshState()
      const q = quotaSnapshot(cfg)
      let at = (await tieba.getAts()).find((x) => String(x.pid) === String(args.postId))
      if (!at) {
        try { at = (await tieba.getReplyMe()).find((x) => String(x.pid) === String(args.postId)) } catch {}
      }
      if (!at) return json({ ok: false, error: '没找到这条 @ 或评论（可能已被删或不在最近通知里）' })
      if (at.replyer.id === me) return json({ ok: false, error: '这条是自己发的，不回自己' })
      if (Date.now() / 1000 - at.time > cfg.mentionMaxAgeMin * 60) {
        return json({ ok: false, error: `这条提醒太久了（超过 ${cfg.mentionMaxAgeMin} 分钟），不回了` })
      }
      if ((st.mentionReplied && st.mentionReplied[at.pid]) || (st.subReplied && st.subReplied[at.pid])) {
        return json({ ok: false, error: '这条 @ 或评论已经回过了' })
      }
      let target
      try { target = await resolveNotificationTarget(at, tieba) }
      catch (error) { return json({ ok: false, error: error.message }) }
      replyTargets.set(String(args.postId), at.fname)
      const floorKey = `${at.tid}:${target.quoteId}`
      const isOwner = tieba.isTiebaOwner(at.replyer, cfg.ownerIds)
      if (cfg.ownerOnlyMention && !isOwner) {
        return json({ ok: false, error: '当前仅响应主人账号的 @（ownerOnlyMention=true），已忽略非主人呼叫。' })
      }
      const maxLen = isOwner ? 500 : 300
      if (text.length > maxLen) return json({ ok: false, error: `正文要 4~${maxLen} 字` })
      const usedOnFloor = Number((st.floorFollowUps || {})[floorKey] || 0)
      if (!isOwner && q.followUpPerFloorLimit > 0 && usedOnFloor >= q.followUpPerFloorLimit) {
        return json({ ok: false, error: `该帖此楼（${floorKey}）已回复 ${q.followUpPerFloorLimit} 次，本楼追问额度已满` })
      }

      // Notification replies must stay under the resolved parent, never fall back to a new floor.
      const mode = 'sub'
      const r = await tieba.replySub({
        tid: at.tid, kw: at.fname, ...target,
        replyUid: String(at.replyer.id), content: text,
        replyName: at.replyer.nameShow, replyPortrait: at.replyer.portrait,
      })
      st.mentionReplies = (Number(st.mentionReplies) || 0) + 1
      st.mentionReplied = st.mentionReplied || {}
      st.mentionReplied[at.pid] = Date.now()
      st.subReplied = st.subReplied || {}
      st.subReplied[at.pid] = Date.now()
      st.floorFollowUps = st.floorFollowUps || {}
      st.floorFollowUps[floorKey] = usedOnFloor + 1
      writeState(st)
      audit({ kind: 'mention-reply', kw: at.fname, tid: at.tid, atPid: at.pid, floorKey, to: at.replyer.nameShow, content: text, newPid: r.pid, mode })
      return json({ ok: true, pid: r.pid, mode, floorKey, floorUsed: st.floorFollowUps[floorKey], to: at.replyer.nameShow, content: text })
    },
  })

  tool({
    name: 'tieba_run_round',
    description: '在聊天里启动一轮模型刷帖（后台跑）。需设置里打开「允许聊天触发一轮」；'
      + '公开回帖仍受原有每轮/每天/间隔闸门限制。',
    parameters: {
      confirm: { type: 'boolean', description: '必须显式传 true：表示使用者让你现在跑一轮' },
    },
    execute: async (args) => {
      if (args.confirm !== true) return json({ ok: false, error: '没确认：启动一轮要传 confirm: true' })
      const cfg = cfgOf()
      if (!cfg.allowChatRun) return json({ ok: false, error: '聊天触发一轮是关着的：去设置 C2 打开「允许聊天触发一轮」' })
      if (process.env.TIEBA_ROUND_ID) return json({ ok: false, error: '已经在某一轮里了，不能套娃再起一轮' })
      if (collecting || roundRunning) return json({ ok: false, error: '已经有一轮在跑了，等它结束' })
      if (!tieba.hasCookie()) return json({ ok: false, error: '还没贴 BDUSS' })
      if (!cfg.bars || !cfg.bars.length) return json({ ok: false, error: '「要刷的吧」是空的，先在设置里填吧名' })
      const stPre = freshState()
      if (cfg.autoReply && stPre.replies >= cfg.replyPerDay) {
        return json({ ok: false, error: `今天的回帖额度用完了（${stPre.replies}/${cfg.replyPerDay}）` })
      }
      roundRunning = true
      const r0 = startRound('chat')
      const logPath = logFile()
      runModelRound({ profile: cfg.headlessProfile, dshBin: cfg.dshBin, roundId: r0.id })
        .then((r) => log(`聊天触发的一轮结束：ok=${r.ok} code=${r.code ?? '-'}`))
        .catch((e) => log(`聊天触发的一轮出错：${e?.message ?? e}`))
        .finally(() => { roundRunning = false; endRound(r0.id) })
      return json({
        ok: true, started: true, roundId: r0.id, log: logPath,
        hint: '后台跑，几分钟；用 tieba_run_status 看进度，跑完看最近日报',
      })
    },
  })

  tool({
    name: 'tieba_run_status',
    description: '看当前刷帖轮是否在跑、今天回了几条、日志在哪。',
    parameters: {},
    execute: async () => {
      const st = freshState()
      return json({
        ok: true, running: roundRunning, collecting, round: st.round || null,
        repliesToday: st.replies, lastRunDate: st.lastRunDate || '',
        lastRun: readLastRun(), log: logFile(),
      })
    },
  })

  tool({
    name: 'tieba_sub_replies',
    description: '读某一层楼下的楼中楼（只读）。pid 是楼层 id（可从 tieba_thread 的 floorIds / hotFloors 拿）；'
      + '只知道楼层号时传 floor，会自动换算。',
    parameters: {
      tid: { type: 'string', required: true, description: '帖子 id' },
      pid: { type: 'string', description: '楼层 id（长数字，不是楼层号）' },
      floor: { type: 'number', description: '楼层号（如 18）；不知道 pid 时用它' },
      pn: { type: 'number', description: '页码，默认 1' },
    },
    execute: async (args) => {
      const tid = String(args.tid)
      let pid = String(args.pid || '').trim()
      let note = ''
      const wantFloor = Number(args.floor) || (/^\d{1,4}$/.test(pid) ? Number(pid) : 0)
      if ((!pid || /^\d{1,4}$/.test(pid)) && wantFloor) {
        const posts = await tieba.hotReplies(tid, { rn: 100 })
        const hit = posts.find((p) => p.floor === wantFloor)
        if (!hit) return json({ ok: false, error: `没找到第 ${wantFloor} 楼（可能被吞或页码不对）` })
        pid = String(hit.id)
        note = `按楼层号 ${wantFloor} 换算成 pid ${pid}`
      }
      if (!pid) return json({ ok: false, error: '要给 pid（楼层 id）或 floor（楼层号）' })
      const subs = await tieba.getSubReplies(tid, pid, { pn: Number(args.pn) || 1 })
      if (!subs.length) return json({ ok: true, tid, pid, count: 0, subs: [], note: (note ? note + '；' : '') + '这层没有楼中楼（或这层已被吞）' })
      return json({ ok: true, tid, pid, count: subs.length, subs, note })
    },
  })

  tool({
    name: 'tieba_reply_sub',
    description: '回复自己评论下的某条楼中楼。⚠️ 公开内容、用用户的号：必须 confirm: true；'
      + '按每帖每楼独立计算回复额度（默认每楼 3 次），不占当天主楼限额。',
    parameters: {
      kw: { type: 'string', required: true, description: '吧名' },
      tid: { type: 'string', required: true, description: '帖子 id' },
      pid: { type: 'string', description: '自己那条评论的楼层 id；不知道就传 floor' },
      floor: { type: 'number', description: '自己那条评论的楼层号（如 18）' },
      subId: { type: 'string', required: true, description: '要回复的楼中楼 id' },
      content: { type: 'string', required: true, description: '回复正文（4~300 字）' },
      confirm: { type: 'boolean', description: '必须显式传 true：表示用户已同意发出去' },
    },
    execute: async (args) => {
      if (args.confirm !== true) return json({ ok: false, error: '没确认：要发公开楼中楼得传 confirm: true' })
      const cfg = cfgOf()
      if (!cfg.allowSubReply) return json({ ok: false, error: '“回复自己楼中楼”功能当前关闭（allowSubReply=false）。不要重试，也不要因此结束本轮。请跳过楼中楼跟进，继续从本吧主楼列表筛选符合条件的帖子并按需用 tieba_reply 回复主楼。' })
      if (!tieba.hasCookie()) return json({ ok: false, error: '还没贴 BDUSS' })
      const text = String(args.content || '').trim()
      if (text.length < 4) return json({ ok: false, error: '正文至少 4 字' })
      if (cfg.toneGate) {
        const hit = toneCheck(text)
        if (hit.length) return json({ ok: false, error: `这句太像客服了（命中：${hit.join('、')}）` })
      }
      const guard = checkOutbound(text)
      if (!guard.ok) return json({ ok: false, error: `这句里有不该发的东西（${guard.hits.join('、')}）` })

      const st = freshState()
      const q = quotaSnapshot(cfg)
      const me = await tieba.selfUid()
      let pid = String(args.pid || '').trim()
      const wantFloor = Number(args.floor) || (/^\d{1,4}$/.test(pid) ? Number(pid) : 0)
      const posts = await tieba.hotReplies(String(args.tid), { rn: 100 })
      if (wantFloor && (!pid || /^\d{1,4}$/.test(pid))) {
        const byFloor = posts.find((p) => p.floor === wantFloor)
        if (byFloor) pid = String(byFloor.id)
      }
      if (!pid) return json({ ok: false, error: '拿不到楼层 pid，无法发送楼中楼' })
      const floor = posts.find((p) => String(p.id) === pid)
      // Verify floor ownership via hotReplies when present, OR via getReplyMe / audit fallback when thread isn't in top 100
      if (floor && floor.authorId !== me) {
        return json({ ok: false, error: '这个楼层不是你自己的评论——楼中楼只回自己的楼' })
      }
      const subs = await tieba.getSubReplies(String(args.tid), pid)
      const sub = subs.find((x) => String(x.id) === String(args.subId))
      if (!sub) return json({ ok: false, error: '没找到这条楼中楼' })
      if (!sub.author.id) return json({ ok: false, error: '拿不到对方 uid，先别回' })
      if (sub.author.id === me) return json({ ok: false, error: '这条是你自己回的，不回自己' })
      if ((st.subReplied && st.subReplied[String(args.subId)]) || (st.mentionReplied && st.mentionReplied[String(args.subId)])) {
        return json({ ok: false, error: '这条楼中楼已经回过了' })
      }
      const isOwner = tieba.isTiebaOwner(sub.author, cfg.ownerIds)
      const maxLen = isOwner ? 500 : 300
      if (text.length > maxLen) return json({ ok: false, error: `正文要 4~${maxLen} 字` })
      const floorKey = `${String(args.tid)}:${pid}`
      const usedOnFloor = Number((st.floorFollowUps || {})[floorKey] || 0)
      if (!isOwner && q.followUpPerFloorLimit > 0 && usedOnFloor >= q.followUpPerFloorLimit) {
        return json({ ok: false, error: `该帖此楼（${floorKey}）已回复 ${q.followUpPerFloorLimit} 次，本楼追问额度已满` })
      }

      const r = await tieba.replySub({
        tid: String(args.tid), kw: String(args.kw), quoteId: pid,
        subPostId: String(args.subId), replyUid: String(sub.author.id), content: text,
        replyName: sub.author.nameShow, replyPortrait: sub.author.portrait,
      })
      st.subReplies = (Number(st.subReplies) || 0) + 1
      if (st.round) st.round.subReplies = (Number(st.round.subReplies) || 0) + 1
      st.subReplied = st.subReplied || {}
      st.subReplied[String(args.subId)] = Date.now()
      st.floorFollowUps = st.floorFollowUps || {}
      st.floorFollowUps[floorKey] = usedOnFloor + 1
      writeState(st)
      audit({ kind: 'sub-reply', kw: args.kw, tid: String(args.tid), pid, floorKey, subId: String(args.subId), to: sub.author.nameShow, content: text, newPid: r.pid })
      return json({ ok: true, pid: r.pid, floorKey, floorUsed: st.floorFollowUps[floorKey], to: sub.author.nameShow, content: text })
    },
  })

  tool({
    name: 'tieba_style_refs',
    description: '从风格库检索这个吧的高赞回复当参考（few-shot）。只学口气，不许照抄。',
    parameters: {
      kw: { type: 'string', required: true, description: '吧名' },
      topic: { type: 'string', description: '帖子标题或一两句内容，用来找相似的参考' },
    },
    execute: async (args) => {
      const r = retrieveStyle(String(args.kw), String(args.topic || ''), 4)
      return json({ ...r, note: '这些是这个吧的真实高赞回复，只学句式和口气，不要复制原句。' })
    },
  })

  tool({
    name: 'tieba_style_observe',
    description: '记 1~3 句「这个吧怎么说话」（要改写，不贴原话）。待得越久，回帖越会像这个吧。',
    parameters: {
      kw: { type: 'string', required: true, description: '吧名' },
      samples: { type: 'array', items: { type: 'string' }, required: true, description: '1~3 句、3~40 字' },
      tags: { type: 'array', items: { type: 'string' }, description: '语气标签：抽象/阴阳/温柔/急躁…' },
      mode: { type: 'string', description: '环境模式：串子/抽象/阴阳/暴躁/温柔/理性/整活（可省，会从 tags 推）' },
    },
    execute: async (args) => {
      if (!cfgOf().evolvePersona) return json({ ok: false, error: '语料浸泡关着（和演化同一个总开关）' })
      const ob = observeBar({ kw: args.kw, samples: args.samples, tags: args.tags, mode: args.mode })
      if (!ob.ok) return json(ob)
      // 长期浸泡：泡够次数就把味道写进底子（受漂移上限保护）
      let soaked = null
      try {
        const p0 = ensurePersona(cfgOf().styleSamples)
        const eff = cfgOf().allowSoak === true ? soakEffect(ob.style, p0) : null
        if (eff) {
          const drift = driftReport()
          if (drift.level === 'high') {
            soaked = { ok: false, note: `漂移已经 ${drift.score}，先不往底子里写了` }
          } else {
            const patchTraits = { [eff.traitKey]: eff.to }
            const samples = eff.sample ? [...p0.voice.samples, eff.sample] : p0.voice.samples
            const p1 = updatePersona({ traits: patchTraits, voice: { samples } }, { reason: eff.reason })
            soaked = { ok: true, version: p1.version, trait: eff.traitKey, from: eff.from, to: eff.to, sample: eff.sample }
            try { appendDiary('private', `🌱 长期浸泡：${eff.reason}\n- 旋钮：${eff.traitKey} ${eff.from} → ${eff.to}${eff.sample ? '\n- 收进底子的语料：「' + eff.sample + '」' : ''}`) } catch { /* ignore */ }
            try { emitEvent('tieba.soak', { kw: ob.style.kw, visits: ob.style.visits, version: p1.version }) } catch { /* ignore */ }
            try { appendTimeline({ type: 'soak', kw: ob.style.kw, visits: ob.style.visits, fromVersion: p0.version, toVersion: p1.version, trait: { key: eff.traitKey, from: eff.from, to: eff.to }, samples: eff.sample ? [eff.sample] : [] }) } catch { /* ignore */ }
          }
        }
      } catch { /* 浸泡失败不影响记录语料 */ }
      return json({ ...ob, soaked, nextSoakIn: SOAK_EVERY - ((ob.style.visits || 0) % SOAK_EVERY) })
    },
  })

  tool({
    name: 'tieba_bar_style',
    description: '取某个吧的语料：回帖前看它，照着这个吧的说话方式来。',
    parameters: { kw: { type: 'string', description: '吧名（默认第一个要刷的吧）' } },
    execute: async (args) => {
      const kw = String((args && args.kw) || cfgOf().bars[0] || '')
      const style = getStyle(kw)
      const traits = effectiveTraits(ensurePersona(cfgOf().styleSamples).traits, style)
      return json({ ok: true, kw, style, traits, modes: Object.keys(MODES), text: renderStyle(style) })
    },
  })

  tool({
    name: 'tieba_new_thread',
    description: '发一个新帖（只发文字）。必须 confirm: true；默认关，每天有上限。',
    parameters: {
      kw: { type: 'string', required: true, description: '吧名' },
      title: { type: 'string', required: true, description: '标题（4~30 字）' },
      content: { type: 'string', required: true, description: '正文（10~2000 字）' },
      confirm: { type: 'boolean', required: true, description: '必须显式传 true' },
    },
    execute: async (args) => {
      if (args.confirm !== true) return json({ ok: false, error: '没确认：要发新帖得传 confirm: true' })
      const cfg = cfgOf()
      if (!cfg.allowNewThread) return json({ ok: false, error: '发帖是关着的（设置页可以打开）' })
      if (!tieba.hasCookie()) return json({ ok: false, error: '还没贴 BDUSS' })
      const guard = checkOutbound(args.content)
      if (!guard.ok) return json({ ok: false, error: `正文里有不该发的东西（${guard.hits.join('、')}）` })
      const st = freshState()
      const nt = st.newThreads || { date: '', count: 0 }
      const used = nt.date === today() ? nt.count : 0
      if (used >= cfg.newThreadPerDay) return json({ ok: false, error: `今天发帖额度用完了（${cfg.newThreadPerDay} 个）` })
      try {
        const r = await tieba.createThread({ kw: String(args.kw), title: String(args.title), content: String(args.content) })
        if (r.ok) {
          st.newThreads = { date: today(), count: used + 1 }
          writeState(st)
          audit({ kind: 'new_thread', kw: args.kw, tid: r.tid, title: args.title, result: r })
          try { emitEvent('tieba.new_thread', { kw: args.kw, tid: r.tid }) } catch { /* ignore */ }
        }
        return json(r)
      } catch (e) { return json({ ok: false, error: e.message }) }
    },
  })

  tool({
    name: 'tieba_reply',
    description: '在一个帖子里回一条。⚠️ 公开内容、用用户的号 —— 必须 confirm: true；'
      + '受「每天 N 条 / 间隔 M 秒 / 同帖一天一次」三道闸限制，且默认配置里是关的。',
    parameters: {
      kw: { type: 'string', description: '吧名' },
      tid: { type: 'string', description: '帖子 id' },
      content: { type: 'string', description: '回复正文（4~1800 字，别放链接；有依据时末尾附 E1 —— 出处）' },
      intent: { type: 'string', description: 'answer=解答疑问 / chat=接话 / share=分享看法 / joke=玩梗；默认 chat' },
      mention: { type: 'string', description: '要在回复里 @ 谁（贴吧昵称）；不传就用配置里的，空着就不 @' },
      confirm: { type: 'boolean', description: '必须显式传 true：表示用户已同意发出去' },
      imageId: { type: 'string', description: '可选：要一起发的图片 ID（库外 ID 当不发图）' },
    },
    execute: async (args) => {
      if (args.confirm !== true) return json({ ok: false, error: '没确认：要发公开回复得传 confirm: true' })
      const cfg = cfgOf()
      if (!cfg.autoReply) return json({ ok: false, error: '回帖是关着的：去设置页打开「允许回帖」' })
      if (!tieba.hasCookie()) return json({ ok: false, error: '还没贴 BDUSS' })

      const st = freshState()
      if (st.round) {
        const used = Number(st.round.replies) || 0
        if (used >= cfg.replyPerRound) {
          return json({ ok: false, error: `本轮额度用完了（每轮 ${cfg.replyPerRound} 条）—— 停手，等下一轮` })
        }
      }
      if (st.replies >= cfg.replyPerDay) return json({ ok: false, error: `今天的额度用完了（${cfg.replyPerDay} 条）` })
      const gap = Date.now() - st.lastReplyAt
      if (process.env.OAK_TIEBA_IGNORE_COOLDOWN_ONCE !== '1' && gap < cfg.replyGapSec * 1000) {
        return json({ ok: false, error: `太快了，再等 ${Math.ceil((cfg.replyGapSec * 1000 - gap) / 1000)} 秒` })
      }
      if (st.seen[`reply:${args.tid}`]) return json({ ok: false, error: '这个帖子今天已经回过了' })

      if (cfg.toneGate) {
        const hit = toneCheck(args.content)
        if (hit.length) {
          return json({ ok: false, error: `这句太像客服了（命中：${hit.join('、')}）—— 改成人话再发，长一点短一点都行` })
        }
      }
      const guard = checkOutbound(args.content)
      if (!guard.ok) {
        return json({ ok: false, error: `这句里有不该发的东西（${guard.hits.join('、')}）—— 改成不带路径和链接的说法` })
      }
      if (cfg.maxThreadAgeDays > 0) {
        const tid = String(args.tid)
        let freshness = threadFreshness.get(tid)
        if (!freshness) {
          try { freshness = await tieba.readThread(tid); threadFreshness.set(tid, freshness) }
          catch { /* 时间未知时放行，避免误杀 */ }
        }
        const ageDays = freshness?.createdDate
          ? (Date.now() - Date.parse(freshness.createdDate)) / 86400000
          : freshness?.ageDays ?? (freshness?.createdAt ? (Date.now() - Number(freshness.createdAt)) / 86400000 : null)
        if (ageDays != null && Number.isFinite(ageDays) && ageDays > cfg.maxThreadAgeDays) {
          return json({ ok: false, error: `该帖发帖已超过 ${cfg.maxThreadAgeDays} 天，已跳过避免挖坟，请改选近期新帖。` })
        }
      }
      const intent = String(args.intent || 'chat')
      if (intent === 'answer' && !cfg.answerQuestions) {
        return json({ ok: false, error: '这条是解答疑问，但配置里关掉了 —— 换个接话/共鸣的角度，或去设置页打开' })
      }
      // @ 谁：参数优先，其次配置；配置里 mentionEvery 为真时才会自动带
      const who = String(args.mention || (cfg.mentionEvery ? cfg.mention : '') || '').trim()
      let body = String(args.content || '').trim()
      if (who && !body.includes('@' + who)) body = body + ' @' + who + ' '
      // 可选发图：只认库内 ID；受限就降级为纯文字（不重试）
      let imageInfo = null
      const wantImage = args.imageId ? String(args.imageId) : ''
      if (wantImage) {
        if (!cfg.allowImages) imageInfo = { id: wantImage, sent: false, note: '发图开关关着，只发文字' }
        else {
          const pick = pickImage({ id: wantImage, kw: String(args.kw), state: st, cfg })
          if (!pick.ok) imageInfo = { id: wantImage, sent: false, note: pick.error }
          else if (!cfg.imagePostExperimental) {
            imageInfo = { id: wantImage, sent: false, note: '带图回帖未开启（实验开关关着），只发文字' }
          } else {
            try {
              const up = await tieba.uploadImage(pick.image.abs, String(args.kw))
              if (!up.ok) throw new Error(up.error || '上传失败')
              const ir = await tieba.replyWithImage({ kw: String(args.kw), tid: String(args.tid), content: body, imageInfo: up.imageInfo })
              if (ir.ok) imageInfo = { id: wantImage, sent: true, note: '已带图发出（实验）' }
              else throw new Error(ir.error || ('no=' + ir.no))
            } catch (e) {
              imageInfo = { id: wantImage, sent: false, note: '带图失败，已降级只发文字' }
              log(`发图失败（${wantImage}）：${e.message}，降级只发文字`)
              try { emitEvent('tieba.image.fallback', { id: wantImage, tid: args.tid, error: e.message }) } catch { /* ignore */ }
            }
          }
        }
      }
      let r
      try {
        r = await tieba.replyFloor({ kw: String(args.kw), tid: String(args.tid), content: body })
      } catch (e) {
        const msg = String(e?.message || e)
        // 楼主限制评论或帖子已删属于确定性拒发：不再回退网页（避免被网页通道的旧报错误导模型）
        if (/238009|230273|评论权限|贴子不存在|帖子不存在/.test(msg)) {
          log(`App 回帖被贴吧确定性拒绝，跳过网页回退：${msg}`)
          return json({ ok: false, error: msg, reasonCode: 'THREAD_RESTRICTED',
            note: '该帖本身限制评论或已删除，与回复字数无关；请直接跳过此帖，不要压缩字数重试，也不要记为长度限制。' })
        }
        log(`App 回帖失败，退回网页：${msg}`)
        try {
          r = await tieba.reply({ kw: String(args.kw), tid: String(args.tid), content: body })
        } catch (fallbackErr) {
          return json({ ok: false, error: `${msg}；网页回退失败：${String(fallbackErr?.message || fallbackErr)}` })
        }
      }
      if (r.ok) {
        st.replies += 1
        const now = Date.now()
        st.lastReplyAt = now
        st.barLastReplyAt = st.barLastReplyAt || {}
        st.barLastReplyAt[args.kw] = now
        if (st.round) st.round.replies = (Number(st.round.replies) || 0) + 1
        st.seen[`reply:${args.tid}`] = Date.now()
        st.replied = st.replied || {}
        st.replied[String(args.tid)] = { kw: String(args.kw), at: Date.now(), content: body.slice(0, 200) }
        writeState(st)
        audit({ kind: 'reply', kw: args.kw, tid: args.tid, intent, mention: who, content: body, result: r })
        try { emitEvent('tieba.reply', { kw: args.kw, tid: args.tid, intent, chars: body.length }) } catch { /* ignore */ }
      }
      if (r.ok) roundBudget.successfulMainReplies += 1
      const sentThisRound = Number(st.round?.replies ?? roundBudget.successfulMainReplies)
      const remainingRound = Math.max(0, cfg.replyPerRound - sentThisRound)
      const remainingToday = quotaSnapshot(cfg).remainingToday
      const note = r.ok
        ? (cfg.replyGapSec >= 300 || remainingRound <= 0 || remainingToday <= 0
          ? '本轮主楼回复已发出，冷却或回复额度已限制继续发送，请直接简洁总结并结束本轮，不要再继续翻找新帖。'
          : `本轮已发出 ${sentThisRound} 条，本轮剩余 ${remainingRound} 条 / 今日剩余 ${remainingToday} 条，请只在已读帖中还有值得回复的新问题时继续答复，否则直接收尾。`) : undefined
      return json({ ...(imageInfo ? { ...r, image: imageInfo } : r), ...(note ? { note } : {}) })
    },
  })

  // ── 固定互动跟进专席（默认所有帖子回复/@共用 1 个固定会话；可选按 tid 单独建会话）──
  const dispatchThreadFollowUps = async (cfg) => {
    if (!cfg.autoReply || (!cfg.allowMentionReply && !cfg.allowSubReply)) return []
    if (!tieba.hasCookie() || !Array.isArray(cfg.bars) || !cfg.bars.length) return []
    const st = freshState()
    const bars = new Set(cfg.bars)
    const now = Date.now()
    const maxAge = (Number(cfg.mentionMaxAgeMin) || 720) * 60
    const pendingByTid = new Map()
    const collect = (items, kind) => {
      for (const a of items || []) {
        if (!a || !a.tid) continue
        const isOwner = tieba.isTiebaOwner(a.replyer, cfg.ownerIds)
        const isMyThread = Boolean(st.replied && st.replied[String(a.tid)])
        if (kind === 'mention' && cfg.ownerOnlyMention && !isOwner) continue
        // Historical participation does not authorize endlessly scheduling a removed bar.
        if (!isOwner && bars.size && !bars.has(a.fname)) continue
        if (now / 1000 - (Number(a.time) || 0) > maxAge) continue
        if ((st.subReplied && st.subReplied[a.pid]) || (st.mentionReplied && st.mentionReplied[a.pid])) continue
        const tid = String(a.tid)
        if (!pendingByTid.has(tid)) pendingByTid.set(tid, { tid, kw: a.fname, title: a.title || '', kind, isOwner })
        else if (isOwner) pendingByTid.get(tid).isOwner = true
      }
    }
    if (cfg.allowMentionReply) {
      try { collect(await tieba.getAts(), 'mention') } catch (e) { log(`拉取 @ 失败：${e.message}`) }
    }
    if (cfg.allowSubReply) {
      try {
        const me = await tieba.selfUid()
        const reps = (await tieba.getReplyMe()).filter((r) => Number(r?.replyer?.id || 0) !== me)
        collect(reps, 'replyme')
      } catch (e) { log(`拉取回复我的失败：${e.message}`) }
    }
    const results = []
    const sorted = [...pendingByTid.values()].sort((x, y) => Number(y.isOwner) - Number(x.isOwner))
    for (const item of sorted.slice(0, 5)) {
      if (roundRunning) break
      roundRunning = true
      const r0 = startRound(`thread:${item.tid}`)
      try {
        log(`${cfg.threadSessions === true ? '按帖专楼' : '共享互动专席'}跟进：${item.kw}吧 p/${item.tid}`)
        const r = await runModelRound({
          profile: cfg.headlessProfile, dshBin: cfg.dshBin, roundId: r0.id,
          threadId: item.tid, threadKw: item.kw, threadTitle: item.title,
          perThreadSession: cfg.threadSessions === true,
        })
        results.push({ tid: item.tid, ok: r.ok, sessionId: r.sessionId })
      } catch (e) {
        log(`帖子 p/${item.tid} 跟进出错：${e?.message ?? e}`)
      } finally {
        roundRunning = false
        endRound(r0.id)
      }
    }
    return results
  }

  // ── 定时自动跑（支持 24h 间隔循环 / 峰谷排班 / 每日一轮，默认关）──────────
  let roundRunning = false
  let collecting = false
  let lastOwnerPollAt = 0
  const pollOwnerUrgent = async (cfg) => {
    if (roundRunning || !cfg.autoReply || (!cfg.allowMentionReply && !cfg.allowSubReply)) return false
    if (!tieba.hasCookie() || !Array.isArray(cfg.ownerIds) || !cfg.ownerIds.length) return false
    if (Date.now() - lastOwnerPollAt < 90_000) return false
    lastOwnerPollAt = Date.now()
    const st = freshState()
    const now = Date.now()
    const maxAge = (Number(cfg.mentionMaxAgeMin) || 720) * 60
    const ownerItems = new Map()
    const scan = (items, kind) => {
      for (const a of items || []) {
        if (!a || !a.tid || !tieba.isTiebaOwner(a.replyer, cfg.ownerIds)) continue
        if (now / 1000 - (Number(a.time) || 0) > maxAge) continue
        if ((st.subReplied && st.subReplied[a.pid]) || (st.mentionReplied && st.mentionReplied[a.pid])) continue
        const tid = String(a.tid)
        if (!ownerItems.has(tid)) ownerItems.set(tid, { tid, kw: a.fname, title: a.title || '', kind })
      }
    }
    if (cfg.allowMentionReply) {
      try { scan(await tieba.getAts(), 'mention') } catch {}
    }
    if (cfg.allowSubReply) {
      try {
        const me = await tieba.selfUid()
        scan((await tieba.getReplyMe()).filter((r) => Number(r?.replyer?.id || 0) !== me), 'replyme')
      } catch {}
    }
    if (!ownerItems.size) return false
    log(`检测到主人 @/回复（${ownerItems.size} 个帖子），立即优先调度响应（不受巡逻间隔限制）`)
    for (const item of ownerItems.values()) {
      if (roundRunning) break
      roundRunning = true
      const r0 = startRound(`owner:${item.tid}`)
      try {
        const r = await runModelRound({
          profile: cfg.headlessProfile, dshBin: cfg.dshBin, roundId: r0.id,
          threadId: item.tid,
          threadKw: item.kw, threadTitle: item.title,
          perThreadSession: cfg.threadSessions === true,
        })
        log(`主人召唤处理结束（p/${item.tid}）：ok=${r.ok}`)
      } catch (e) {
        log(`主人召唤处理出错（p/${item.tid}）：${e?.message ?? e}`)
      } finally {
        roundRunning = false
        endRound(r0.id)
      }
    }
    return true
  }

  const maybeAutoRun = async () => {
    const cfg = cfgOf()
    if (roundRunning || !tieba.hasCookie()) return
    // Due patrols take priority; urgent replies may run between patrol intervals.
    const intervalDue = cfg.intervalEnabled && Date.now() - Number(readSchedule().lastRunAt || 0) >= Math.max(15, Number(cfg.intervalMin) || 60) * 60_000
    if (!intervalDue && await pollOwnerUrgent(cfg)) return
    if (!cfg.intervalEnabled && !cfg.autoRun && !cfg.peakValley) return
    if (!cfg.bars || cfg.bars.length === 0) { log('没设置要刷的吧，跳过这一轮'); return }
    const sched = readSchedule()
    if (cfg.intervalEnabled) {
      const gapMs = Math.max(15, Number(cfg.intervalMin) || 60) * 60_000
      if (sched.lastRunAt && Date.now() - sched.lastRunAt < gapMs) return
      const cd = tieba.readCooldown()
      if (cd.active) return
      sched.lastRunAt = Date.now()
      writeSchedule(sched)
    } else {
      const COOLDOWN = 6 * 3600_000
      if (sched.lastRunAt && Date.now() - sched.lastRunAt < COOLDOWN) {
        return // 冷却中：兜底，防 runs 记录丢了导致连环触发
      }
      if (cfg.peakValley) {
        // 峰谷模式：落在哪个谷时窗口，就每个窗口跑一次（照刷B站：中午 / 晚上 各一个子开关）
        const win = currentWindow()
        if (!win) return
        if (win === 'noon' && !cfg.noon) return
        if (win === 'night' && !cfg.night) return
        if (sched.runs[win] === today()) return
        sched.runs[win] = today()   // 先标记，失败也不至于一分钟一跑
        sched.lastRunAt = Date.now()
        writeSchedule(sched)
      } else {
        if (freshState().lastRunDate === today()) return
        if (new Date().getHours() < cfg.runHour) return
        if (cfg.valleyOnly && !isValley()) { log('现在是高峰，等谷时再跑'); return }
      }
    }
    // Start the patrol before optional notification follow-ups; stale notifications must not starve it.
    if (roundRunning) return
    roundRunning = true
    const r0 = startRound('auto')
    try {
      sched.lastRunAt = Date.now(); writeSchedule(sched)
      log(`自动跑一轮：mode=${cfg.intervalEnabled ? `interval(${cfg.intervalMin}m)` : (cfg.peakValley ? 'peakValley' : 'daily')} profile=${cfg.headlessProfile}`)
      const r = await runModelRound({ profile: cfg.headlessProfile, dshBin: cfg.dshBin, roundId: r0.id })
      if (r.ok) { const s2 = freshState(); s2.lastRunDate = today(); s2.round = null; writeState(s2); log('一轮跑成功了') }
      else { endRound() }
      log(`一轮结束：ok=${r.ok} code=${r.code ?? '-'} 日志=${r.log}`)
    } catch (e) {
      log(`跑一轮出错：${e?.message ?? e}`)
    } finally { roundRunning = false; endRound(r0.id) }
  }
  if (NO_SCHEDULE) {
    log('在 headless 子进程里：不启动调度器（防自我复制）')
    ctx.effect(() => startHeartbeat(process.env.TIEBA_ROUND_ID || ''), 'tieba-duty heartbeat')
  } else {
    const runTimer = setInterval(() => { maybeAutoRun().catch(() => {}) }, 60_000)
    setTimeout(() => { maybeAutoRun().catch(() => {}) }, 8_000)
    ctx.effect(() => () => clearInterval(runTimer), 'tieba-duty: 每日一轮定时器')
  }

  // ── 每天自动签到（仅调度器进程持有，headless 子进程不挂定时器）───────────────
  if (!NO_SCHEDULE) {
    const timer = setInterval(() => {
      try {
        const cfg = cfgOf()
        if (!cfg.autoSign || !tieba.hasCookie()) return
        const st = freshState()
        if (new Date().getHours() < cfg.signHour) return
        for (const kw of cfg.bars) {
          if (st.signed[kw] === today()) continue
          tieba.sign(kw)
            .then((r) => { if (r.ok) { st.signed[kw] = today(); writeState(st) } })
            .catch((e) => log(`签到 ${kw} 失败：${e.message}`))
        }
        st.seen = pruneSeen(st.seen)
        writeState(st)
      } catch (e) { log(`定时器出错：${e?.message ?? e}`) }
    }, 60_000)
    ctx.effect(() => () => clearInterval(timer), 'tieba-duty: 签到定时器')
  }

  const curl0 = checkCurl(true)
  if (!curl0.ok) log('⚠️ 找不到 curl —— 贴吧请求会全部失败，请先装 curl')
  else log(`curl ✓ ${curl0.version}`)

  const c0 = cfgOf()
  try { ensurePersona(c0.styleSamples) } catch (e) { log(`人设初始化失败：${e.message}`) }
  log(`已挂载（${c0.bars.join(' / ')}；签到=${c0.autoSign ? '开' : '关'}；回帖=${c0.autoReply ? `开(${c0.replyPerDay}/天)` : '关'}）`)
}
