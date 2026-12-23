import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { parseList, parseThread, parsePageResponse } from '../lib/tieba.js'
import { normalize, DEFAULTS } from '../lib/config.mjs'

const src = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const toolSource = name => {
  const at = src.indexOf(`    name: '${name}',`)
  return src.slice(src.lastIndexOf('  tool({', at), src.indexOf('\n  })', at) + 5)
}
function threadTool(readThread, readPerRound = 3) {
  const st = { seen: {} }
  const budget = { threads: new Map() }
  const make = new Function('tool', 'cfgOf', 'tieba', 'roundBudget', 'threadFreshness', 'freshState', 'writeState', 'json', 'log', toolSource('tieba_thread'))
  let tool
  make(t => { tool = t }, () => ({ readPerRound }), { readThread, hotReplies: async () => [] }, budget, new Map(), () => st, () => {}, x => x, () => {})
  return tool
}

test('protobuf first-floor timestamp is preserved with date and age', () => {
  const varint = value => {
    const bytes = []
    do { const byte = value % 128; value = Math.floor(value / 128); bytes.push(byte + (value ? 128 : 0)) } while (value)
    return Buffer.from(bytes)
  }
  const field = (no, value) => Buffer.concat([varint(no * 8), varint(value)])
  const message = (no, body) => Buffer.concat([varint(no * 8 + 2), varint(body.length), body])
  const seconds = Math.floor(Date.now() / 1000) - 30 * 86400
  const post = Buffer.concat([field(1, 123), field(3, 1), field(4, seconds)])
  const parsed = parsePageResponse(message(2, message(6, post)))
  assert.equal(parsed[0].createdDate, new Date(seconds * 1000).toISOString())
  assert.ok(parsed[0].ageDays > 14)
})

test('creation timestamps accept seconds, milliseconds and first-floor date with China offset', () => {
  const seconds = Math.floor((Date.now() - 20 * 86400000) / 1000)
  for (const value of [seconds, seconds * 1000]) {
    const p = parseThread(`<script>{"create_time":${value}}</script>`)
    assert.equal(p.createdAt, seconds * 1000)
    assert.ok(p.ageDays > 14)
    assert.equal(p.createdDate, new Date(seconds * 1000).toISOString())
  }
  const html = `<div data-field='{"content":{"post_no":1,"date":"2026-01-01 12:30"}}'><div class="post_tail_wrap">2026-01-01 12:30</div></div>`
  assert.equal(parseThread(html).createdDate, '2026-01-01T04:30:00.000Z')
  assert.ok(parseThread(`<script>{"create_time":${Math.floor(Date.now() / 1000)}}</script>`).ageDays < 1)
})

test('unknown, yearless and reply-only timestamps remain unknown without misclassifying image URL dates', () => {
  for (const html of ['', '<img src="https://example.com/2024-01-01 12:00">', '<li data-tid="2" fn="2"><span class="list_item_time">2024-01-01 12:00</span></li>']) {
    assert.equal(parseThread(html).createdDate, null)
    assert.equal(parseThread(html).ageDays, null)
  }
  const fixture = fs.readFileSync(new URL('./fixtures/thread.html', import.meta.url), 'utf8')
  assert.match(fixture, /list_item_time">10-18 11:00/)
  assert.equal(parseThread(fixture).createdDate, null)
  const list = parseList(fs.readFileSync(new URL('./fixtures/bar-list.html', import.meta.url), 'utf8'))
  assert.ok(list.threads.length > 0)
  assert.ok(list.threads.every(t => !t.createdDate))
})

test('freshness configuration defaults and boundaries', () => {
  assert.equal(DEFAULTS.maxThreadAgeDays, 14)
  assert.equal(normalize().maxThreadAgeDays, 14)
  assert.equal(normalize({ maxThreadAgeDays: 0 }).maxThreadAgeDays, 0)
  assert.equal(normalize({ maxThreadAgeDays: 99999 }).maxThreadAgeDays, 3650)
})

test('settings extension renders exactly four direct subcards and freshness input', () => {
  const client = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const start = client.indexOf("h('div', { key: 'ext'")
  const end = client.indexOf("h('div', { key: 'auto'", start)
  let grid
  const cardSource = client.slice(start, end)
  const boundary = cardSource.lastIndexOf('\n          ]),')
  const expr = cardSource.slice(0, boundary).trim().replace(/,$/, '')
  grid = new Function('h', 'Sw', 'c', 'save', 'num', `return ${expr}`)((tag, props, children) => ({ tag, props, children }), 'switch', {}, () => {}, () => ({}))
  assert.equal(grid.children.length, 4)
  assert.ok(grid.children.every(c => c.tag === 'div' && c.props.className === 'tb-subcard'))
  assert.deepEqual(grid.children.map(c => c.props.key), ['mrbox', 'subbox', 'ntbox', 'imgbox'])
  assert.match(cardSource, /num\('maxThreadAgeDays'\)/)
  assert.doesNotMatch(client.slice(client.indexOf("key: 'quota'"), end), /四道闸|C1/)
})

test('thread read budget blocks distinct threads, caches repeats and reserves concurrent reads', async () => {
  const calls = []
  const tool = threadTool(async tid => { calls.push(tid); await Promise.resolve(); return { tid, floors: [], kw: '' } })
  const [first, cached] = await Promise.all([tool.execute({ tid: '1' }), tool.execute({ tid: '1' })])
  assert.equal(first.tid, '1')
  assert.equal(cached._cached, true)
  await tool.execute({ tid: '2' })
  await tool.execute({ tid: '3' })
  assert.match((await tool.execute({ tid: '4' })).error, /本轮读帖预算已用完（最多 3 篇）/)
  assert.equal((await tool.execute({ tid: '1' }))._cached, true)
  assert.deepEqual(calls, ['1', '2', '3'])
})

function replyTool({ ageDays = null, gap = 30, roundReplies = 0, limit = 3, remainingToday = 10, fetchFails = false } = {}) {
  const state = { round: { replies: roundReplies }, replies: 0, lastReplyAt: 0, seen: {} }
  const cfg = { autoReply: true, maxThreadAgeDays: 14, replyPerRound: limit, replyPerDay: 20, replyGapSec: gap }
  const freshness = new Map()
  if (ageDays !== null) freshness.set('1', { ageDays })
  let sends = 0
  let result
  new Function('tool','cfgOf','tieba','freshState','writeState','threadFreshness','roundBudget','quotaSnapshot','toneCheck','checkOutbound','json','audit','emitEvent','log', toolSource('tieba_reply'))(
    t => { result = t }, () => cfg,
    { hasCookie: () => true, readThread: async () => { if(fetchFails) throw Error('offline'); return { ageDays } }, replyFloor: async () => { sends++; return { ok: true } } },
    () => state, () => {}, freshness, { successfulMainReplies: 0 }, () => ({ remainingToday }), () => [], () => ({ ok: true }), x => x, () => {}, () => {}, () => {})
  return { execute: () => result.execute({ confirm: true, tid: '1', kw: 'test', content: '有依据的具体讨论' }), sends: () => sends }
}

test('main reply rejects clearly old threads and allows recent, unknown and unavailable timestamps', async () => {
  const old = replyTool({ ageDays: 20 })
  assert.match((await old.execute()).error, /该帖发帖已超过 14 天/)
  assert.equal(old.sends(), 0)
  for (const args of [{ ageDays: 1 }, {}, { fetchFails: true }]) {
    const recent = replyTool(args)
    assert.equal((await recent.execute()).ok, true)
    assert.equal(recent.sends(), 1)
  }
})

test('short cooldown preserves discretionary multiple replies and long cooldown or exhausted quotas closes round', async () => {
  const short = await replyTool().execute()
  assert.ok(short.note.includes('本轮已发出 1 条，本轮剩余 2 条 / 今日剩余 10 条'))
  for (const args of [{ gap: 300 }, { limit: 1 }, { remainingToday: 0 }]) {
    assert.match((await replyTool(args).execute()).note, /结束本轮/)
  }
})

test('settings and persona repeats return compact cached hints while quota stays current', async () => {
  const budget = { settings: null, persona: null }
  let configReads = 0
  let personaReads = 0
  let tool
  const make = name => new Function('tool', 'cfgOf', 'roundBudget', 'quotaSnapshot', 'resolvePersona', 'ensurePersona', 'renderForPrompt', 'json', toolSource(name))(
    t => { tool = t }, () => { configReads++; return { styleSamples: '样本' } }, budget,
    () => ({ remainingToday: 9 }), () => ({ text: '人设' }), () => { personaReads++; return { voice: { samples: ['样本'] } } }, () => '提示', x => x)
  make('tieba_settings')
  assert.equal((await tool.execute({})).styleSamples, '样本')
  assert.equal((await tool.execute({}))._cached, true)
  assert.equal(configReads, 1)
  make('tieba_persona')
  assert.equal((await tool.execute({})).text, '人设')
  const cached = await tool.execute({})
  assert.equal(cached._cached, true)
  assert.equal(cached.prompt, undefined)
  assert.equal(personaReads, 1)
  assert.equal(configReads, 2)
})

test('same thread pagination uses separate page caches without spending another distinct-thread slot', async () => {
  const pages = []
  const tool = threadTool(async (tid, { pn }) => { pages.push(pn); return { tid, floors: [] } }, 1)
  await tool.execute({ tid: '1', pn: 1 })
  await tool.execute({ tid: '1', pn: 2 })
  assert.equal((await tool.execute({ tid: '1', pn: 2 }))._cached, true)
  assert.equal((await tool.execute({ tid: '2' })).ok, false)
  assert.deepEqual(pages, [1, 2])
})
