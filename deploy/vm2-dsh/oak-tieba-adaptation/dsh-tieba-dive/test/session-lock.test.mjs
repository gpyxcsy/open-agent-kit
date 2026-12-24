import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { publicRunError, readLastRun, writeLastRun } from '../lib/run-result.mjs'
import { runRound, writeSessionMap, readSessionMap, isRunning, deleteEphemeralSession } from '../lib/runner.mjs'

const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
// Execute the real closure with injected local fakes: no model, network, public replies or DSH service.
const start = src.indexOf('  const runModelRound = async (options) => {')
const end = src.indexOf('\n\n  /** 开一轮', start)
assert.ok(start >= 0 && end > start)
const makeRound = new Function('deps', `
  const { cfgOf, freshState, prepareModelMapping, runRound, publicRunError,
    modelMappingPublicError, writeLastRun, log, noteError, deleteEphemeralSession, readSessionMap } = deps
  const ctx = {}
  let lastError = null
  ${src.slice(start, end)}
  return runModelRound
`)
const bars = ['马克思主义哲学', '马克思主义', '哲学', '经济', '历史']

function temporaryHome(operation) {
  return async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tieba-session-lock-'))
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try { await operation(home) } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      fs.rmSync(home, { recursive: true, force: true })
    }
  }
}

function harness(secondResult) {
  const called = [], calls = [], logs = [], errors = []
  let cleaned = 0
  const removed = []
  const run = makeRound({
    cfgOf: () => ({ bars, headlessProfile: 'fixture' }), freshState: () => ({}),
    prepareModelMapping: async () => ({ patchFile: 'fixture', selection: { provider: 'fixture', model: 'fixture' },
      cleanup: async () => { cleaned++ } }),
    runRound: async options => {
      const { barKw } = options
      called.push(barKw)
      calls.push(options)
      if (typeof secondResult === 'function') return secondResult(called.length, options)
      return called.length === 2 ? secondResult : { ok: true, code: 0, sessionId: `session-${called.length}` }
    },
    publicRunError, modelMappingPublicError: () => 'mapping fixture', writeLastRun,
    deleteEphemeralSession: sessionId => { removed.push(sessionId); return { deleted: true } },
    readSessionMap,
    log: message => logs.push(message), noteError: (_where, message) => errors.push(message),
  })
  return { run, called, calls, logs, errors, cleaned: () => cleaned, removed }
}

test('public lock and busy errors describe preserved fixed sessions without forking', () => {
  const locked = publicRunError('SESSION_LOCKED')
  assert.doesNotMatch(locked, /清空|重置映射/)
  assert.match(locked, /固定会话.*其他活动写入者.*独立临时会话.*保留原会话映射.*临时会话也失败/)
  assert.equal(publicRunError('ROUND_BUSY'), '上一轮仍在运行或停止清理中，请等待完成。')
  assert.match(publicRunError('CONTEXT_WINDOW_EXCEEDED'), /映射已保留/)
})

test('second-bar SESSION_LOCKED retries once in an independent session and preserves every mapping', temporaryHome(async home => {
  const original = { '马克思主义': 'session-fixed', '哲学': 'session-other' }
  writeSessionMap({ barSessions: original })
  const mapPath = path.join(home, 'tieba-duty', 'sessions.json')
  const before = fs.readFileSync(mapPath, 'utf8')
  const h = harness(n => n === 2 ? { ok: false, code: 1, errorCode: 'SESSION_LOCKED', error: publicRunError('SESSION_LOCKED') }
    : { ok: true, code: 0, sessionId: `temporary-${n}` })
  const result = await h.run({ roundId: 'fixture', trigger: 'manual', ignoreCooldown: true })
  assert.deepEqual(h.called, [bars[0], bars[1], bars[1], ...bars.slice(2)])
  assert.equal(result.ok, true)
  assert.equal(h.calls[2].forceNewSession, true)
  assert.equal(h.calls[2].sessionId, '')
  assert.equal(h.calls[2].ignoreCooldown, true)
  assert.equal(h.calls[2].roundId, 'fixture')
  assert.equal(result.barResults[1].fallbackSession, true)
  assert.equal(result.barResults[1].note, '原固定会话正被 Web 页签占用，本轮已用独立临时会话执行并在结束后自动清理（原会话映射未变）')
  assert.deepEqual(h.removed, ['temporary-3'])
  assert.equal(fs.readFileSync(mapPath, 'utf8'), before)
  assert.equal(h.logs.length, 2)
  assert.match(h.logs[0], /SESSION_LOCKED.*重试一次.*原会话映射未变/)
  assert.equal(h.cleaned(), 1)
  const last = readLastRun()
  assert.equal(last.ok, true)
  assert.equal(last.bars[1].fallbackSession, true)
  assert.equal(h.errors.length, 0)
}))

for (const errorCode of ['TIMEOUT', '', 'ROUND_BUSY']) {
  test(`${errorCode || 'ordinary code=1'} never retries the same bar`, temporaryHome(async () => {
    const failed = harness(() => ({ ok: false, code: 1, errorCode }))
    assert.equal((await failed.run({ barKw: '哲学' })).ok, false)
    assert.equal(failed.calls.length, 1)
    assert.equal(failed.calls[0].forceNewSession, undefined)
  }))
}

test('a failed temporary session is returned without another retry', temporaryHome(async () => {
  const h = harness(n => ({ ok: false, code: 1, errorCode: n === 1 ? 'SESSION_LOCKED' : 'TIMEOUT' }))
  const result = await h.run({ barKw: '哲学' })
  assert.equal(h.calls.length, 2)
  assert.equal(result.errorCode, 'TIMEOUT')
  assert.equal(result.ok, false)
}))

for (const [name, failure] of [
  ['INTERRUPTED', { errorCode: 'INTERRUPTED' }],
  ['timedOut', { timedOut: true, errorCode: 'TIMEOUT' }],
  ['ROUND_BUSY', { errorCode: 'ROUND_BUSY' }],
]) {
  test(`${name} on second bar stops later bars immediately`, temporaryHome(async () => {
    const h = harness({ ok: false, ...failure })
    const result = await h.run({})
    assert.deepEqual(h.called, bars.slice(0, 2))
    assert.equal(result.ok, false)
    assert.equal(result.errorCode, failure.errorCode)
    assert.equal(readLastRun().bars.length, 2)
    assert.equal(h.cleaned(), 1)
  }))
}

test('ROUND_BUSY during fallback stops later bars immediately', temporaryHome(async () => {
  const h = harness(n => n === 2 ? { ok: false, errorCode: 'SESSION_LOCKED' }
    : n === 3 ? { ok: false, errorCode: 'ROUND_BUSY', error: publicRunError('ROUND_BUSY') }
      : { ok: true, code: 0 })
  const result = await h.run({})
  assert.deepEqual(h.called, [bars[0], bars[1], bars[1]])
  assert.equal(result.ok, false)
  assert.equal(result.errorCode, 'ROUND_BUSY')
  assert.equal(result.barResults.length, 2)
}))

test('all successful bars remain successful', temporaryHome(async () => {
  const h = harness({ ok: true, code: 0 })
  const result = await h.run({})
  assert.deepEqual(h.called, bars)
  assert.equal(result.ok, true)
  assert.equal(readLastRun().ok, true)
  assert.equal(h.errors.length, 0)
}))

test('in-process reentry returns ROUND_BUSY, not a session-file lock', temporaryHome(async () => {
  // Node exits on the synthetic DSH flags, but current is synchronously owned until its close event.
  const pending = runRound({ dshBin: process.execPath, customPrompt: 'local fixture', timeoutMs: 3000 })
  try {
    assert.equal(isRunning(), true)
    const blocked = await runRound({ dshBin: process.execPath, customPrompt: 'must not spawn' })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.errorCode, 'ROUND_BUSY')
    assert.equal(blocked.error, publicRunError('ROUND_BUSY'))
  } finally { await pending }
  assert.equal(isRunning(), false)
}))

test('existing round.lock returns ROUND_BUSY and preserves lock plus all bar mappings', temporaryHome(async home => {
  const original = { '马克思主义': 'session-fixed', '哲学': 'session-other' }
  writeSessionMap({ barSessions: original })
  const lock = path.join(home, 'tieba-duty', 'round.lock')
  const text = JSON.stringify({ pid: process.pid, at: Date.now() })
  fs.writeFileSync(lock, text)
  const result = await runRound({ barKw: '马克思主义', dshBin: 'must-not-spawn' })
  assert.equal(result.errorCode, 'ROUND_BUSY')
  assert.equal(result.error, publicRunError('ROUND_BUSY'))
  assert.equal(fs.readFileSync(lock, 'utf8'), text)
  assert.deepEqual(readSessionMap().barSessions, original)
}))

test('daily success marker remains conditional on the whole patrol succeeding', () => {
  const auto = src.slice(src.indexOf('  const maybeAutoRun ='), src.indexOf('  if (NO_SCHEDULE)', src.indexOf('  const maybeAutoRun =')))
  assert.match(auto, /if \(r\.ok\) \{ const s2 = freshState\(\); s2\.lastRunDate = today\(\)/)
  assert.doesNotMatch(auto, /SESSION_LOCKED|clearSessionMap/)
  const status = src.slice(src.indexOf("if (sub === '/run-status'"), src.indexOf("if (sub === '/logs'"))
  assert.doesNotMatch(status, /SESSION_LOCKED|clearSessionMap/)
})
