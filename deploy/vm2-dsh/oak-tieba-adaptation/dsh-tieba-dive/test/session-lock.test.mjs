import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { publicRunError, readLastRun, writeLastRun } from '../lib/run-result.mjs'
import { runRound, writeSessionMap, readSessionMap, isRunning } from '../lib/runner.mjs'

const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
// Execute the real closure with injected local fakes: no model, network, public replies or DSH service.
const start = src.indexOf('  const runModelRound = async (options) => {')
const end = src.indexOf('\n\n  /** 开一轮', start)
assert.ok(start >= 0 && end > start)
const makeRound = new Function('deps', `
  const { cfgOf, freshState, prepareModelMapping, runRound, publicRunError,
    modelMappingPublicError, writeLastRun, log, noteError } = deps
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
  const called = [], logs = [], errors = []
  let cleaned = 0
  const run = makeRound({
    cfgOf: () => ({ bars, headlessProfile: 'fixture' }), freshState: () => ({}),
    prepareModelMapping: async () => ({ patchFile: 'fixture', selection: { provider: 'fixture', model: 'fixture' },
      cleanup: async () => { cleaned++ } }),
    runRound: async ({ barKw }) => {
      called.push(barKw)
      if (typeof secondResult === 'function') return secondResult(called.length)
      return called.length === 2 ? secondResult : { ok: true, code: 0, sessionId: `session-${called.length}` }
    },
    publicRunError, modelMappingPublicError: () => 'mapping fixture', writeLastRun,
    log: message => logs.push(message), noteError: (_where, message) => errors.push(message),
  })
  return { run, called, logs, errors, cleaned: () => cleaned }
}

test('public lock and busy errors describe preserved fixed sessions without forking', () => {
  const locked = publicRunError('SESSION_LOCKED')
  assert.doesNotMatch(locked, /新建独立巡逻会话|清空|重置映射/)
  assert.match(locked, /固定会话.*另一处.*写锁.*跳过.*保留原会话映射.*关闭占用或重启贴吧服务/)
  assert.equal(publicRunError('ROUND_BUSY'), '上一轮仍在运行或停止清理中，请等待完成。')
  assert.match(publicRunError('CONTEXT_WINDOW_EXCEEDED'), /映射已保留/)
})

test('second-bar SESSION_LOCKED skips only that bar and persists all five results', temporaryHome(async () => {
  const h = harness({ ok: false, code: 1, errorCode: 'SESSION_LOCKED', error: publicRunError('SESSION_LOCKED') })
  const result = await h.run({ roundId: 'fixture' })
  assert.deepEqual(h.called, bars)
  assert.equal(result.ok, false)
  assert.equal(result.errorCode, 'SESSION_LOCKED')
  assert.match(result.error, /部分贴吧完成（4\/5）.*成功4吧，失败1吧.*已跳过：马克思主义。/)
  assert.equal(h.logs.length, 1)
  assert.match(h.logs[0], /马克思主义吧.*SESSION_LOCKED.*继续巡逻其余吧/)
  assert.equal(h.cleaned(), 1)
  const last = readLastRun()
  assert.equal(last.ok, false)
  assert.equal(last.errorCode, 'SESSION_LOCKED')
  assert.equal(last.error, result.error)
  assert.deepEqual(last.bars.map(item => [item.bar, item.ok]), bars.map((bar, i) => [bar, i !== 1]))
  assert.equal(h.errors[0], last.error)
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

test('later round-wide busy failure outranks an earlier per-bar lock and stays sanitized', temporaryHome(async () => {
  const h = harness(n => n === 2 ? { ok: false, errorCode: 'SESSION_LOCKED' }
    : n === 3 ? { ok: false, errorCode: 'ROUND_BUSY', error: 'fixture-secret-must-not-leak' }
      : { ok: true, code: 0 })
  const result = await h.run({})
  assert.deepEqual(h.called, bars.slice(0, 3))
  assert.equal(result.ok, false)
  assert.equal(result.errorCode, 'ROUND_BUSY')
  assert.match(result.error, /成功1吧，失败2吧，未执行2吧.*已跳过：马克思主义。.*上一轮仍在运行/)
  assert.doesNotMatch(result.error, /fixture-secret/)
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
