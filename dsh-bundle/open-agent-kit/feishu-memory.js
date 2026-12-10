import { randomUUID } from 'node:crypto'

export const name = 'oak-feishu-memory'
export const inject = []

const inputPrefix = /^(?:<dsh_im_(source|source_guidance|reply_to|context)>[\s\S]*?<\/dsh_im_\1>\s*)/u
const feishuInput = /^feishu-(?:steer-)?[0-9a-f-]{36}$/iu
const contextSource = { kind: 'plugin:oak-feishu-memory', form: 'notice', summary: 'OAK 长期记忆上下文' }
const mcpPrefix = 'mcp__open-agent-kit__'
const scopedTools = new Set(['smart_rag_query', 'memory_recall', 'memory_remember', 'distill_and_promote', 'run_retention_prune', 'runtime_switches'])

function plainText(blocks) {
  return (Array.isArray(blocks) ? blocks : [])
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n').trim()
}

function inboundText(message) {
  if (message?.role !== 'user' || message.source?.kind !== 'user' || !feishuInput.test(message.source.rpcId)) return ''
  let text = plainText(message.content)
  while (inputPrefix.test(text)) text = text.replace(inputPrefix, '')
  return text.trim()
}

function isFeishuConversation(conversation) {
  return conversation?.channel === 'feishu' && ['dm', 'direct', 'group', 'thread'].includes(conversation.chatType)
}

export function apply(ctx) {
  const token = process.env.OAK_FEISHU_MEM_TOKEN || process.env.MCP_HTTP_TOKEN
  const rawUrl = process.env.OAK_FEISHU_MEM_URL || 'http://127.0.0.1:8074'
  const endpoint = URL.parse(rawUrl)
  if (!token || endpoint?.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1'
      || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') return

  ctx.inject(['dshIm'], (imCtx) => {
    const im = imCtx.get('dshIm')
    const lifetime = new AbortController()
    const turns = new WeakMap()
    const deliveries = new WeakMap()

    const describe = async sessionId => im.describeConversationSync?.(sessionId) ?? await im.describeConversation?.(sessionId)
    const post = async (route, data, signal) => {
      const res = await fetch(new URL(route, endpoint), {
        method: 'POST', redirect: 'error', signal,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
      if (!res.ok) throw new Error('Feishu memory request failed')
      return res.json()
    }

    function forward(session, route, data) {
      const previous = deliveries.get(session) ?? Promise.resolve()
      const current = previous.then(async () => {
        const conversation = await describe(session.id)
        if (!isFeishuConversation(conversation) || (data.directOnly && !['dm', 'direct'].includes(conversation.chatType))) return
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])
        await post(route, { ...conversation, ...data, sessionId: session.id }, signal)
      }).catch(() => {
        if (!lifetime.signal.aborted) imCtx.logger('oak-feishu-memory').warn('Feishu memory event delivery failed')
      })
      deliveries.set(session, current)
    }

    imCtx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
      const decision = await next()
      if (step !== 1 || decision?.kind !== 'enter' || signal?.aborted || !agent?.session?.id) return decision
      const messages = decision.messages
      const query = messages.map(inboundText).filter(Boolean).join('\n').slice(0, 4000)
      if (!query || query.startsWith('/')) return decision
      const deadline = AbortSignal.any([lifetime.signal, AbortSignal.timeout(2500), ...(signal ? [signal] : [])])
      try {
        const recall = async () => {
          const conversation = await describe(agent.session.id)
          if (!isFeishuConversation(conversation) || conversation.senderIsBot) return ''
          await deliveries.get(agent.session)
          deadline.throwIfAborted()
          const result = await post('/recall', { ...conversation, sessionId: agent.session.id, query }, deadline)
          return typeof result.context === 'string' ? result.context.trim() : ''
        }
        const { promise, resolve } = Promise.withResolvers()
        const abort = () => resolve('')
        deadline.addEventListener('abort', abort, { once: true })
        let text
        try {
          text = await Promise.race([recall(), promise])
        } finally {
          deadline.removeEventListener('abort', abort)
        }
        if (deadline.aborted || !text) return decision
        const notice = { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: contextSource }
        return { ...decision, messages: [notice, ...messages] }
      } catch {
        return decision
      }
    }, { global: true, prepend: true })

    // Enterprise preset clients have a fixed Web principal. Resolve these same
    // tools against the actual Feishu scope before their static client runs.
    imCtx.on('tools/execute', async (execution, next) => {
      if (!execution.name.startsWith(mcpPrefix) || !execution.agent?.session?.id) return next()
      const tool = execution.name.slice(mcpPrefix.length)
      if (!scopedTools.has(tool)) return next()
      const sid = execution.agent.session.id
      const deadline = AbortSignal.any([lifetime.signal, execution.signal, AbortSignal.timeout(15000)])
      try {
        const conversation = await describe(sid)
        if (!isFeishuConversation(conversation)) return next()
        const result = await post('/tool', { ...conversation, sessionId: sid, tool, arguments: execution.arguments }, deadline)
        return { isError: false, value: result.value, content: result.content }
      } catch {
        const message = '飞书会话的 OAK 记忆工具暂不可用。'
        return { isError: true, error: { message }, content: [{ type: 'text', text: message }] }
      }
    }, { global: true, prepend: true })

    imCtx.on('session/event', (session, event) => {
      if (!session?.id) return
      const data = event.data
      const ts = Number.isFinite(event.time) ? event.time / 1000 : undefined
      if (event.type === 'turn/start') {
        turns.set(session, { turn: data.turn, inbound: false, assistant: null })
      } else if (event.type === 'user/message' && event.surfaceOp === 'append') {
        const text = inboundText(data)
        if (!text) return
        const turn = turns.get(session)
        if (turn) turn.inbound = true
        // Group history already holds the original with its platform message ID.
        forward(session, '/capture', { text: text.slice(0, 4000), directOnly: true,
          isBot: false, messageId: data.id || `${session.id}-${event.seq}`, ts })
      } else if (event.type === 'assistant/message' && event.surfaceOp === 'append') {
        const turn = turns.get(session)
        if (turn?.turn !== data.turn) return
        const text = plainText(data.message?.content)
        turn.assistant = !data.interrupted && text && !data.message.content.some(block => block.type === 'tool-call')
          ? { text: text.slice(0, 4000), isBot: true, messageId: data.message.id || `${session.id}-${event.seq}`, ts }
          : null
      } else if (event.type === 'turn/end') {
        const turn = turns.get(session)
        turns.delete(session)
        if (turn?.inbound && turn.turn === data.turn && turn.assistant && ['completed', 'max-tokens'].includes(data.reason?.kind)) {
          forward(session, '/capture', turn.assistant)
        }
      } else if (event.type === 'compaction/summary') {
        const summary = plainText(data.summary).slice(0, 16000)
        if (summary) forward(session, '/compaction', { summary, compactionId: data.compactionId ?? String(event.seq) })
      }
    }, { global: true })
    imCtx.effect(() => () => lifetime.abort())
  })
}
