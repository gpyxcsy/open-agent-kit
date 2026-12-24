import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { runRound, readSessionMap, writeSessionMap, clearSessionMap, buildBarPatrolPrompt, deleteEphemeralSession } from '../lib/runner.mjs'

test('bar session map is durable and explicit reset clears it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tieba-bar-map-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    writeSessionMap({ barSessions: { '哲学': 'session-one', '经济': 'session-two' }, threads: {} })
    assert.deepEqual(readSessionMap().barSessions, { '哲学': 'session-one', '经济': 'session-two' })
    assert.deepEqual(clearSessionMap().barSessions, {})
    assert.deepEqual(readSessionMap().barSessions, {})
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('ephemeral session cleanup removes only unmapped safe session directories', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tieba-session-clean-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = root
  const sessionsRoot = path.join(root, 'sessions')
  const temporary = 'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const bar = 'session-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  try {
    fs.mkdirSync(path.join(sessionsRoot, 'workspace', temporary), { recursive: true })
    fs.mkdirSync(path.join(sessionsRoot, 'workspace', bar), { recursive: true })
    writeSessionMap({ patrolSessionId: 'session-cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      followUpSessionId: 'session-dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      threads: { post: 'session-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }, barSessions: { 哲学: bar } })

    assert.deepEqual(deleteEphemeralSession(temporary), { deleted: true })
    assert.equal(fs.existsSync(path.join(sessionsRoot, 'workspace', temporary)), false)
    for (const mappedId of [bar, 'session-cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      'session-dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'session-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee']) {
      assert.deepEqual(deleteEphemeralSession(mappedId), { deleted: false, reason: 'session-is-mapped' })
    }
    for (const sessionId of ['../session-aaaaaaaa', 'session-../../etc', 'session-ABCDEF12', '', null]) {
      assert.deepEqual(deleteEphemeralSession(sessionId), { deleted: false, reason: 'invalid-session-id' })
    }
    assert.equal(fs.existsSync(path.join(sessionsRoot, 'workspace', bar)), true)
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('disabled follow-up settings produce main-floor fixed-session prompt and memory projection', async () => {
  const { memoryInput } = await import('../../oak-philosophy-bridge/index.js')
  const prompt = buildBarPatrolPrompt('哲学', { allowMentionReply: false, allowSubReply: false })
  assert.match(prompt, /allowMentionReply=false/)
  assert.match(prompt, /\n/)
  assert.doesNotMatch(prompt, /\\n/)
  assert.match(prompt, /allowSubReply=false/)
  assert.match(prompt, /不要调用 tieba_mentions、tieba_replyme、tieba_reply_mention、tieba_reply_sub/)
  assert.match(prompt, /继续.*主楼|主楼.*答复/)
  assert.equal(memoryInput(prompt), '[固定巡逻启动]')
})

test('bar patrol and follow-ups reuse one session; temporary sessions never change mappings', { skip: process.platform === 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tieba-bar-run-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    const bin = path.join(root, 'fake-dsh.mjs')
    const capture = path.join(root, 'args.json')
    const failure = path.join(root, 'failure')
    fs.writeFileSync(bin, `#!/usr/bin/env node\nimport fs from 'node:fs';const a=process.argv.slice(2);fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify(a));const j=a.indexOf('--session-id');const id=j>=0?a[j+1]:'session-'+Date.now();console.log(JSON.stringify({type:'start',sessionId:id}));if(fs.existsSync(${JSON.stringify(failure)})){console.error(fs.readFileSync(${JSON.stringify(failure)},'utf8'));process.exitCode=1;}\n`)
    fs.chmodSync(bin, 0o700)
    const run = options => runRound({ dshBin: bin, timeoutMs: 3000, ...options })
    assert.equal((await run({ barKw: '哲学' })).ok, true)
    const one = readSessionMap().barSessions['哲学']
    assert.ok(one)
    assert.equal((await run({ threadId: '123', threadKw: '哲学', perThreadSession: true })).sessionId, one)
    assert.ok(JSON.parse(fs.readFileSync(capture)).includes(one))
    assert.equal((await run({ barKw: '经济' })).ok, true)
    const two = readSessionMap().barSessions['经济']
    assert.ok(two)
    assert.notEqual(one, two)

    const mapPath = path.join(root, 'tieba-duty', 'sessions.json')
    const before = fs.readFileSync(mapPath, 'utf8')
    const temporary = await run({ barKw: '哲学', forceNewSession: true, sessionId: '', trigger: 'manual', ignoreCooldown: true })
    assert.equal(temporary.ok, true)
    assert.notEqual(temporary.sessionId, one)
    assert.equal(JSON.parse(fs.readFileSync(capture)).includes('--session-id'), false)
    assert.equal(fs.readFileSync(mapPath, 'utf8'), before)

    for (const error of ['SERVER', 'TRANSPORT', 'CONTEXT_WINDOW_EXCEEDED', 'SESSION_LOCKED']) {
      fs.writeFileSync(failure, error === 'SESSION_LOCKED'
        ? 'session "fixture" is already owned by an active write handle'
        : `dsh: ${error}: synthetic failure`)
      const result = await run({ barKw: '哲学' })
      assert.equal(result.ok, false)
      assert.equal(result.errorCode, error)
      assert.deepEqual(readSessionMap().barSessions, { '哲学': one, '经济': two })
    }
    assert.equal(readSessionMap().patrolSessionId, '')
    assert.equal(readSessionMap().followUpSessionId, '')
    assert.deepEqual(readSessionMap().threads, {})
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    fs.rmSync(root, { recursive: true, force: true })
  }
})
