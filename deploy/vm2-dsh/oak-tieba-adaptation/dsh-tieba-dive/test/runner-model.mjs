import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { runRound, readSessionMap } from '../lib/runner.mjs'
import { writeLastRun, readLastRun, publicRunError } from '../lib/run-result.mjs'

// No network / DSH / channel requests: the child process only emits synthetic JSON.
test('runner forwards model overlay on new and reused sessions, records safe failures', { skip: process.platform === 'win32' }, async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tieba-runner-model-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = temp
  try {
    const child = path.join(temp, 'fake-dsh.mjs')
    const capture = path.join(temp, 'args.json')
    const overlay = path.join(temp, 'model-patch.json')
    fs.writeFileSync(overlay, '[]')
    fs.writeFileSync(child, `#!/usr/bin/env node\nimport fs from 'node:fs';\nconst args=process.argv.slice(2);fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify(args));\nconsole.log(JSON.stringify({type:'start',sessionId:'session-fixture'}));\nif(fs.existsSync(${JSON.stringify(path.join(temp, 'fail'))})){console.error('dsh: MISSING_CREDENTIAL: provider-secret-must-not-leak');process.exitCode=1;}\n`)
    fs.chmodSync(child, 0o700)
    let r = await runRound({ dshBin: child, customPrompt: 'fixture', modelPatch: overlay, timeoutMs: 3000 })
    assert.equal(r.ok, true)
    assert.deepEqual(JSON.parse(fs.readFileSync(capture)), ['--profile', 'headless', '--patch', overlay, '--json', 'fixture'])
    fs.mkdirSync(path.join(temp, 'sessions', 'fixture-ws', 'session-fixture'), { recursive: true })
    fs.writeFileSync(path.join(temp, 'fail'), '')
    r = await runRound({ dshBin: child, customPrompt: 'fixture-again', modelPatch: overlay, timeoutMs: 3000 })
    assert.equal(r.ok, false)
    assert.equal(r.errorCode, 'MISSING_CREDENTIAL')
    assert.doesNotMatch(r.error, /provider-secret/)
    assert.match(r.error, /凭据/)
    assert.equal(readSessionMap().patrolSessionId, 'session-fixture')
    assert.deepEqual(JSON.parse(fs.readFileSync(capture)), ['--profile', 'headless', '--patch', overlay, '--session-id', 'session-fixture', '--json', 'fixture-again'])
    // Follow-ups in one bar share that bar's session, not a global follow-up slot.
    fs.unlinkSync(path.join(temp, 'fail'))
    const rFollow1 = await runRound({ dshBin: child, threadId: '1001', threadKw: '哲学', threadTitle: '帖子一', modelPatch: overlay, timeoutMs: 3000 })
    assert.equal(rFollow1.ok, true)
    assert.equal(readSessionMap().barSessions['哲学'], 'session-fixture')
    assert.equal(readSessionMap().followUpSessionId, '')
    const rFollow2 = await runRound({ dshBin: child, threadId: '1002', threadKw: '哲学', threadTitle: '帖子二', modelPatch: overlay, timeoutMs: 3000 })
    assert.equal(rFollow2.ok, true)
    assert.deepEqual(JSON.parse(fs.readFileSync(capture)).slice(0, 6), ['--profile', 'headless', '--patch', overlay, '--session-id', 'session-fixture'])
    assert.equal(fs.existsSync(path.join(temp, 'tieba-duty', 'round.lock')), false)
    writeLastRun({ ok: false, startedAt: 1, finishedAt: 2, error: r.error, model: { provider: 'fixture', model: 'm' } })
    assert.equal(readLastRun().ok, false)
    assert.equal(fs.statSync(path.join(temp, 'tieba-duty', 'last-run.json')).mode & 0o777, 0o600)
    assert.match(publicRunError('TIMEOUT'), /超时/)
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    fs.rmSync(temp, { recursive: true, force: true })
  }
})
