import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { apply } from '../dsh-bundle/open-agent-kit/im-memory.js'

const session = { id: 'feishu-session' }
const conversation = { channel: 'feishu', chatType: 'dm', senderId: 'ou_lin', chatId: null }
const input = { id: 'input', role: 'user', source: { kind: 'user', rpcId: 'feishu-12345678-1234-1234-1234-123456789012' },
  content: [{ type: 'text', text: '<dsh_im_source>{"channel":"feishu","senderId":"ou_lin","senderName":"小林"}</dsh_im_source>\n\n部署流程？' }] }

test('Feishu host prepends recall once, captures final turns and scopes MCP tools', async (t) => {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push([req.url, JSON.parse(Buffer.concat(chunks).toString()), req.headers.authorization])
    const result = req.url === '/recall'
      ? { context: '已知记忆', speakerPrompt: '当前发言人称呼：林工', recentGroupContext: '【本群最近聊天记录】\n- 小林: 刚发了日志' }
      : req.url === '/recent'
        ? { speakerPrompt: '当前发言人称呼：林工', recentGroupContext: '【本群最近聊天记录】\n- 小林: 刚发了日志' }
        : req.url === '/tool'
          ? { value: { decision: 'recalled' }, content: [{ type: 'text', text: 'scoped' }] } : {}
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(result))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const env = process.env
  process.env = { ...env, OAK_FEISHU_MEM_TOKEN: 'fixture-token', OAK_FEISHU_MEM_URL: `http://127.0.0.1:${server.address().port}` }
  t.after(() => { process.env = env })
  const listeners = new Map()
  const disposers = []
  const ctx = {
    inject(names, activate) { assert.deepEqual(names, ['dshIm']); activate(this) },
    get() { return { describeConversationSync: sid => sid === session.id ? conversation : null } },
    on(name, listener, options) { listeners.set(name, listener); assert.equal(options.global, true) },
    effect(callback) { disposers.push(callback()) },
    logger() { return { warn() {} } },
  }
  apply(ctx)
  t.after(() => disposers.forEach(dispose => dispose()))
  const signal = new AbortController().signal
  const decision = { kind: 'enter', startsRequestSeries: true, messages: [input] }
  const step = (step, target = session) => listeners.get('agent/pre-step')({ agent: { session: target }, step, signal }, async () => decision)
  assert.equal(await step(2), decision)
  assert.equal(await step(1, { id: 'web-session' }), decision)
  const out = await step(1)
  assert.equal(out.messages[0], input)
  assert.equal(out.messages[1].source.kind, 'plugin:dsh-im')
  assert.equal(out.messages[1].source.form, 'notice')
  assert.match(out.messages[1].content[0].text, /本群最近聊天记录/)
  assert.equal(out.messages[2].source.kind, 'plugin:dsh-im')
  assert.equal(out.messages[2].content[0].text, '已知记忆')
  assert.equal(out.messages[3].source.kind, 'plugin:dsh-im')
  assert.equal(out.messages[3].content[0].text, '当前发言人称呼：林工')
  assert.equal(out.startsRequestSeries, true)
  const event = (type, data, surfaceOp) => listeners.get('session/event')(session, { type, data, surfaceOp, time: 100000 })
  event('turn/start', { turn: 1 })
  event('user/message', out.messages[1], 'append')
  event('user/message', input, 'append')
  event('assistant/message', { turn: 1, message: { id: 'intermediate', content: [{ type: 'tool-call' }, { type: 'text', text: '探索' }] } }, 'append')
  event('assistant/message', { turn: 1, message: { id: 'final', content: [{ type: 'text', text: '上线说明' }] } }, 'append')
  event('turn/end', { turn: 1, reason: { kind: 'completed' } })
  event('compaction/summary', { compactionId: 'summary', summary: [{ type: 'text', text: '摘要' }] })
  await step(1)
  // `recall` waits for prior `/capture` & `/compaction` deliveries while `/recent` runs immediately in parallel.
  assert.deepEqual(requests.map(([path]) => path).filter(p => p !== '/recent'), ['/recall', '/capture', '/capture', '/compaction', '/recall'])
  assert.equal(requests.filter(([path]) => path === '/recent').length, 2)
  assert.equal(requests.find(([path]) => path === '/recall')[1].query, '部署流程？')
  assert.equal(requests.filter(([path]) => path === '/capture')[1][1].messageId, 'final')
  assert.ok(requests.every(([, , auth]) => auth === 'Bearer fixture-token'))
  const tool = listeners.get('tools/execute')
  const execution = { agent: { session }, name: 'mcp__open-agent-kit__memory_recall', arguments: { query: '部署', requested_user_id: 'ou_lin' }, signal }
  const result = await tool(execution, () => assert.fail('Must not execute with the Web principal'))
  assert.deepEqual(result.value, { content: [{ type: 'text', text: 'scoped' }], structuredContent: { decision: 'recalled' } })
  assert.equal(requests.at(-1)[1].arguments.requested_user_id, undefined)
  assert.equal(await tool({ ...execution, agent: { session: { id: 'web-session' } } }, async () => 'web'), 'web')
})
