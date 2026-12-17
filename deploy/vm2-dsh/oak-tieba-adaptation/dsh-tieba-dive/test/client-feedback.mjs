import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

// Execute the actual factory's pure control functions, without mounting React/DOM
// or exporting private helpers from the production client.
const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const marker = '    const CSS = `'
assert.equal(source.split(marker).length, 2)
let controls
const isolated = source.replace(marker,
  '    return { beginRunFeedback, advanceRunFeedback, runFeedbackMessage };\n' + marker)
vm.runInNewContext(isolated, { window: { __ModuleLoader__: { load({ factory }) {
  controls = factory((id) => {
    assert.equal(id, 'react')
    return { createElement() { throw new Error('Pure tests must not render') } }
  })
} } } }, { timeout: 1000, filename: 'client.js' })
const { beginRunFeedback: begin, advanceRunFeedback: poll, runFeedbackMessage: message } = controls
const idle = () => ({ phase: 'idle', resultKey: '' })
const old = { ok: true, startedAt: 1000, finishedAt: 2000 }
const failure = { ok: false, startedAt: 3000, finishedAt: 4000, error: 'headless model unavailable', code: 2,
  model: { provider: 'test-provider', model: 'test-model' } }
let checks = 0
function check(name, fn) { fn(); checks++; console.log('PASS ' + name) }

check('accepted start remains neutral and explicitly unfinished', () => {
  const msg = message(begin(idle(), { started: true, startedAt: 3000 }))
  assert.equal(msg.ok, null)
  assert.equal(msg.tone, 'info')
  assert.match(msg.text, /尚未完成/)
})
check('running snapshot cannot report success from a persisted previous result', () => {
  const state = poll(begin(idle(), { startedAt: 3000 }), {
    ok: true, busy: true, running: true, round: { startedAt: 3000 }, lastRun: old })
  assert.equal(state.phase, 'running')
  assert.equal(message(state).tone, 'info')
  assert.equal(message(state).ok, null)
})
check('new completed failure turns red with error, exit code and applied model', () => {
  const state = poll(begin(idle(), { startedAt: 3000 }), { ok: true, busy: false, lastRun: failure })
  assert.equal(state.phase, 'failed')
  assert.equal(message(state).ok, false)
  assert.equal(message(state).tone, 'err')
  assert.match(message(state).text, /headless model unavailable/)
  assert.match(message(state).text, /退出码 2/)
  assert.match(message(state).text, /test-provider \/ test-model/)
})
check('new successful result shows completed only after busy clears', () => {
  const pending = begin(idle(), { startedAt: 3000 })
  const result = { ...failure, ok: true, error: null, code: 0 }
  const running = poll(pending, { ok: true, busy: true, running: true, round: { startedAt: 3000 }, lastRun: result })
  assert.equal(message(running).tone, 'info')
  const completed = poll(running, { ok: true, busy: false, lastRun: result })
  assert.equal(completed.phase, 'completed')
  assert.equal(message(completed).tone, 'ok')
  assert.match(message(completed).text, /已完成/)
})
check('old lastRun cannot complete a newer running round after busy clears', () => {
  const pending = begin(idle(), { startedAt: 3000 })
  const running = poll(pending, { running: true, round: { startedAt: 3000 }, lastRun: old })
  assert.equal(poll(running, { busy: false, lastRun: old }), running)
  assert.equal(message(running).ok, null)
})
check('delayed old running response cannot replace newer round state', () => {
  const pending = begin(idle(), { startedAt: 3000 })
  assert.equal(poll(pending, { running: true, round: { startedAt: 1000 }, lastRun: old }), pending)
})
check('instant completion works without observing a running poll', () => {
  const pending = begin(idle(), { startedAt: 3000 })
  assert.equal(poll(pending, { busy: false, lastRun: failure }).phase, 'failed')
})
check('page reload restores durable failure and does not repeat the same result', () => {
  const failed = poll(idle(), { busy: false, lastRun: failure })
  assert.equal(failed.phase, 'failed')
  assert.equal(message(failed).tone, 'err')
  assert.equal(poll(failed, { busy: false, lastRun: failure }), failed)
})
check('invalid or unavailable poll never implies completion', () => {
  const pending = begin(idle(), { startedAt: 3000 })
  for (const snapshot of [null, { ok: false, lastRun: failure }, {}, { lastRun: { startedAt: 3000 } }]) {
    assert.equal(poll(pending, snapshot), pending)
  }
})
check('server timestamps work as ISO strings and round response fallback', () => {
  const start = '2026-12-17T04:00:00.000Z'
  const pending = begin(idle(), { round: { startedAt: start } })
  assert.equal(poll(pending, { lastRun: { ok: true, startedAt: start, finishedAt: '2026-12-17T04:01:00.000Z' } }).phase, 'completed')
})
check('collection summary survives model completion and collection errors remain visible', () => {
  const pending = begin(idle(), { startedAt: 3000 }, '3 吧 0 帖；某吧采集失败', false)
  const completed = poll(pending, { lastRun: { ...failure, ok: true } })
  assert.equal(message(completed).tone, 'err')
  assert.match(message(completed).text, /3 吧 0 帖/)
  assert.match(message(completed).text, /模型轮已完成/)
})
check('collection-only activity does not create a never-completing model round', () => {
  const state = idle()
  assert.equal(poll(state, { busy: true, collecting: true, running: false }), state)
})
check('repeated running poll preserves state and does not overwrite unrelated notifications', () => {
  const running = poll(begin(idle(), { startedAt: 3000 }), { running: true, round: { startedAt: 3000 } })
  assert.equal(poll(running, { running: true, round: { startedAt: 3000 } }), running)
})
check('a newer independently started round clears an old collection summary', () => {
  const completed = poll(begin(idle(), { startedAt: 1000 }, 'OLD SUMMARY'), { lastRun: old })
  const newer = poll(completed, { running: true, round: { startedAt: 3000 }, lastRun: old })
  assert.equal(newer.phase, 'running')
  assert.doesNotMatch(message(newer).text, /OLD SUMMARY/)
})
check('client has explicit neutral/red styles and no fabricated model fallback', () => {
  assert.match(source, /\.tb-toast\.info, \.tb-msg\.info/)
  assert.match(source, /\.tb-msg\.err[\s\S]*?color: var\(--tb-err\)/)
  assert.doesNotMatch(source, /vibeai:gpt-6|gemini:gemini-4/)
  assert.match(source, /读取 Web 模型列表失败/)
  assert.match(source, /status && status\.lastError/)
})
console.log(`client-feedback: ${checks} offline checks passed`)
