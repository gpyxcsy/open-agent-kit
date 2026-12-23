import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { orderBarsForPatrol, computeCooldown, classifyToolDenyCode } from '../lib/rotation.mjs'
import { freshState, writeState, audit, replyAuditRows, auditFile, stateFile } from '../lib/state.mjs'
import { publicRunError, readLastRun, writeLastRun } from '../lib/run-result.mjs'

const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const slice = (start, end) => src.slice(src.indexOf(start), src.indexOf(end, src.indexOf(start)))
const make = new Function('deps', `
  const { cfgOf, freshState, writeState, prepareModelMapping, runRound, publicRunError,
    modelMappingPublicError, writeLastRun, log, noteError, orderBarsForPatrol,
    computeCooldown, replyAuditRows, readOakGuard } = deps
  const ctx = {}; let lastError = null; let roundDenies = {}
  ${slice('  const quotaSnapshot =', '\n\n\n  const barRoundCounts =')}
  ${slice('  const barRoundCounts =', '\n\n  if (typeof ctx.settings')}
  ${slice('  const runModelRound = async (options) => {', '\n\n  /** 开一轮')}
  return { run: runModelRound, quota: quotaSnapshot,
    deny: (kw, code) => { roundDenies[kw] = { count: (roundDenies[kw]?.count || 0) + 1, lastReason: code } } }
`)
const bars = ['马哲', '哲学', '经济', '历史', '文学']
function local(fn) {
  return async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tieba-rotation-'))
    const old = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try { await fn(home) } finally {
      if (old === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = old
      fs.rmSync(home, { recursive: true, force: true })
    }
  }
}
function harness(operation = async () => ({ ok: true }), override = {}) {
  const cfg = { bars, autoReply: true, replyPerDay: 20, replyPerRound: 1, replyGapSec: 1800, ...override }
  const called = [], logs = []
  const h = make({ cfgOf: () => cfg, freshState, writeState, orderBarsForPatrol, computeCooldown,
    replyAuditRows, readOakGuard: () => ({ policy: { allowSend: true }, dailyUsed: 0, pendingCount: 0 }),
    prepareModelMapping: async () => ({ patchFile: 'fixture', cleanup: async () => {} }),
    runRound: async options => { called.push(options); return operation(options) },
    publicRunError, modelMappingPublicError: () => 'mapping fixture', writeLastRun,
    log: text => logs.push(text), noteError: () => {} })
  return { ...h, called, logs, cfg }
}
function sent(kw, at = Date.now()) {
  const st = freshState(); st.lastReplyAt = at; st.replies++; st.barLastReplyAt[kw] = at
  writeState(st); audit({ kind: 'reply', kw, result: { ok: true } })
}

test('fair ordering moves just-sent 马哲 last, oldest first, round-robin ties, trims and deduplicates', () => {
  assert.deepEqual(orderBarsForPatrol(bars, { 马哲: 99 }), [...bars.slice(1), '马哲'])
  assert.deepEqual(orderBarsForPatrol(['甲', '乙', '丙'], { 甲: 30, 乙: 10, 丙: 20 }), ['乙', '丙', '甲'])
  assert.deepEqual(orderBarsForPatrol(['甲', '乙', '丙'], {}, 4), ['乙', '丙', '甲'])
  assert.deepEqual(orderBarsForPatrol([' ', '甲', '', '甲', ' 乙 ', null]), ['甲', '乙'])
  assert.deepEqual(orderBarsForPatrol([], {}, 5), [])
})
test('cooldown uses milliseconds exactly and rounds remaining seconds upwards', () => {
  assert.deepEqual(computeCooldown({ replyGapSec: 1800 }, 1000, 1001), { lastReplyAt: 1000, nextReplyAt: 1801000, gapRemainingSec: 1800 })
  assert.equal(computeCooldown({ replyGapSec: 1800 }, 1000, 1800999).gapRemainingSec, 1)
  assert.equal(computeCooldown({ replyGapSec: 1800 }, 1000, 1801000).gapRemainingSec, 0)
  assert.deepEqual(computeCooldown({ replyGapSec: 1800 }, 0), { lastReplyAt: 0, nextReplyAt: 0, gapRemainingSec: 0 })
})
test('audit seeds latest successful per-bar timestamp read-only and ignores malformed JSON and IO', local(() => {
  assert.deepEqual(freshState().barLastReplyAt, {})
  audit({ kind: 'reply', kw: '哲学', at: '2026-12-01T00:00:00Z', result: { ok: true } })
  fs.appendFileSync(auditFile(), '{broken\nnull\n')
  audit({ kind: 'reply', kw: '哲学', at: '2026-12-02T00:00:00Z', result: { ok: true } })
  audit({ kind: 'reply', kw: '历史', result: { ok: false } })
  const before = fs.readFileSync(auditFile(), 'utf8')
  const st = freshState()
  assert.equal(st.barLastReplyAt.哲学, Date.parse('2026-12-02T00:00:00Z'))
  assert.equal(st.barLastReplyAt.历史, undefined)
  assert.equal(st.barOrderCursor, 0)
  assert.equal(fs.existsSync(stateFile()), false)
  assert.equal(fs.readFileSync(auditFile(), 'utf8'), before)
  writeState({ ...st, barLastReplyAt: { 马哲: 100 }, barOrderCursor: 3 })
  assert.deepEqual(freshState().barLastReplyAt, { 马哲: 100 })
  assert.equal(freshState().barOrderCursor, 3)
}))
test('first send prevents starting bars two through five, retains all states and overall success', local(async () => {
  const h = harness(async ({ barKw }) => { sent(barKw); return { ok: true } })
  const r = await h.run({})
  assert.equal(h.called.length, 1)
  assert.equal(r.ok, true)
  const last = readLastRun()
  assert.equal(last.bars.length, 5)
  assert.equal(last.bars[0].sentCount, 1)
  for (const item of last.bars.slice(1)) {
    assert.equal(item.skipped, true); assert.equal(item.skipReason, 'RATE_COOLDOWN')
    assert.equal(item.sentCount, 0); assert.equal(item.deniedCount, 0); assert.equal(item.denyReason, 'RATE_COOLDOWN')
  }
  assert.equal(h.logs.length, 4)
  assert.equal(freshState().barOrderCursor, 1)
}))
test('manual ignoreCooldown runs despite global cooldown and keeps daily quota gate', local(async () => {
  sent('马哲')
  const h = harness()
  const result = await h.run({ trigger: 'manual', ignoreCooldown: true })
  assert.equal(h.called.length, 5)
  assert.ok(result.barResults.every(item => item.skipReason !== 'RATE_COOLDOWN'))
  assert.equal(h.cfg.replyGapSec, 1800)
}))
test('manual ignoreCooldown still blocks when daily quota is exhausted', local(async () => {
  sent('马哲')
  const st = freshState(); st.replies = 20; writeState(st)
  const h = harness()
  const result = await h.run({ trigger: 'manual', ignoreCooldown: true })
  assert.equal(h.called.length, 0)
  assert.ok(result.barResults.every(item => item.skipReason === 'QUOTA_EXHAUSTED'))
}))
test('auto trigger cannot spoof ignoreCooldown', local(async () => {
  sent('马哲')
  const h = harness()
  const result = await h.run({ trigger: 'auto', ignoreCooldown: true })
  assert.equal(h.called.length, 0)
  assert.equal(result.errorCode, 'RATE_COOLDOWN')
}))
test('whole cooldown patrol returns RATE_COOLDOWN without one runRound call', local(async () => {
  sent('马哲')
  const h = harness(); const r = await h.run({})
  assert.equal(h.called.length, 0); assert.equal(r.ok, false); assert.equal(r.errorCode, 'RATE_COOLDOWN')
  assert.match(r.error, /全局发帖冷却中，还需等待 \d+ 秒，未启动重复轮次。/)
  assert.equal(readLastRun().bars.length, 5)
}))
test('daily quota preflight skips every remaining bar and successful first send remains successful', local(async () => {
  const st = freshState(); st.replies = 19; writeState(st)
  const h = harness(async ({ barKw }) => { sent(barKw); return { ok: true } })
  assert.equal((await h.run({})).ok, true)
  assert.equal(h.called.length, 1)
  assert.ok(readLastRun().bars.slice(1).every(item => item.skipReason === 'QUOTA_EXHAUSTED'))
}))
test('explicit bar and thread follow-up are not skipped by global cooldown or daily quota', local(async () => {
  sent('马哲'); const st = freshState(); st.replies = 20; writeState(st)
  const h = harness()
  assert.equal((await h.run({ barKw: '哲学' })).ok, true)
  assert.equal((await h.run({ threadId: '123', threadKw: '历史' })).ok, true)
  assert.equal(h.called.length, 2)
  assert.equal(freshState().barOrderCursor, 0)
}))
test('quotaSnapshot exposes exact cooldown, remaining round and fair order without weakening 1800/20 config', local(() => {
  const now = Date.now; const at = now()
  const st = freshState(); st.lastReplyAt = at; st.replies = 3; st.round = { replies: 1 }; st.barLastReplyAt = { 马哲: at }; writeState(st)
  Date.now = () => at + 1234
  try {
    const h = harness(); const q = h.quota()
    assert.equal(q.lastReplyAt, at); assert.equal(q.nextReplyAt, at + 1800000)
    assert.equal(q.gapRemainingSec, 1799); assert.equal(q.canReplyNow, false)
    assert.equal(q.remainingToday, 17); assert.equal(q.remainingRound, 0)
    assert.deepEqual(q.barLastReplyAt, { 马哲: at }); assert.deepEqual(q.orderedBars, [...bars.slice(1), '马哲'])
    assert.equal(h.cfg.replyGapSec, 1800); assert.equal(h.cfg.replyPerDay, 20)
    Date.now = () => at + 1800000
    assert.equal(h.quota().canReplyNow, true)
  } finally { Date.now = now }
}))
test('successful delivery followed by context overflow explicitly warns against blind retry', local(async () => {
  const h = harness(async ({ barKw }) => { sent(barKw); return { ok: false, errorCode: 'CONTEXT_WINDOW_EXCEEDED', error: publicRunError('CONTEXT_WINDOW_EXCEEDED') } })
  const r = await h.run({})
  assert.equal(r.ok, false); assert.equal(r.errorCode, 'CONTEXT_WINDOW_EXCEEDED')
  assert.match(r.error, /（马哲吧已成功发出 1 条，请勿盲目重跑）/)
  assert.equal(readLastRun().bars[0].sentCount, 1)
}))
test('per-bar denial counts combine metadata audit and local memory without double counting', local(async () => {
  let h
  h = harness(async ({ barKw }) => {
    h.deny(barKw, 'STYLE_REJECTED')
    audit({ kind: 'reply-denied', kw: barKw, reasonCode: 'STYLE_REJECTED' })
    return { ok: true }
  }, { bars: ['哲学'] })
  await h.run({})
  const item = readLastRun().bars[0]
  assert.equal(item.deniedCount, 1); assert.equal(item.denyReason, 'STYLE_REJECTED'); assert.equal(item.sentCount, 0)
}))
test('all three reply tools attach reasonCode and keep only per-bar count and lastReason metadata', local(async () => {
  const registered = [], roundDenies = {}
  const register = new Function('deps', `
    const { ctx, hostDefineTool, classifyToolDenyCode, replyTargets, freshState, roundDenies, audit, noteError, log } = deps
    ${slice('  const tool = (spec) => {', '\n  // 返回「对象」')}
    return tool
  `)({ ctx: { tools: { register: value => registered.push(value) } }, hostDefineTool: value => value,
    classifyToolDenyCode, replyTargets: new Map([['123', '哲学']]), freshState, roundDenies, audit,
    noteError: () => {}, log: () => {} })
  for (const name of ['tieba_reply', 'tieba_reply_sub', 'tieba_reply_mention']) {
    register({ name, execute: async () => ({ ok: false, error: '没确认：公开回复要传 confirm: true' }) })
    const value = await registered.at(-1).execute({ ...(name.endsWith('mention') ? { postId: '123' } : { kw: '哲学' }), content: '不要留存的正文' })
    assert.equal(value.reasonCode, 'UNAUTHORIZED')
  }
  assert.deepEqual(roundDenies, { 哲学: { count: 3, lastReason: 'UNAUTHORIZED' } })
  const text = fs.readFileSync(auditFile(), 'utf8')
  assert.doesNotMatch(text, /不要留存的正文|confirm|BDUSS/)
  assert.equal(replyAuditRows({ includeDenies: true }).length, 3)
}))
test('tool deny codes distinguish cooldown quota authorization thread duplicate style and security', () => {
  for (const [reason, code] of [
    ['太快了，再等 1800 秒', 'RATE_COOLDOWN'], ['本轮额度用完了', 'QUOTA_EXHAUSTED'],
    ['尚未授权公开发送', 'UNAUTHORIZED'], ['该帖此楼已回复 3 次，本楼追问额度已满', 'THREAD_LIMIT'],
    ['这个帖子今天已经回过了', 'DUPLICATE_THREAD'], ['这句太像客服了', 'STYLE_REJECTED'],
    ['这句里有不该发的东西', 'SECURITY_BLOCKED'], ['未知拒绝', 'DENIED'],
  ]) assert.equal(classifyToolDenyCode(reason), code)
})
