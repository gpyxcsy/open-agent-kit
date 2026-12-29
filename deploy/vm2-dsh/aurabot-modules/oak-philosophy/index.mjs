import { createConnection } from 'node:net';
import { connectPeer } from './rpc.mjs';
import { splitLongItems } from './long-message.mjs';

const SOCKET = '/run/oak-qq/bridge.sock';
const TOOL_UNAVAILABLE = { ok: false, message: 'OAK 当前不可用。' };
export const REPLY_RPC_MS = 165_000;
const PRIVATE_REPLY_BLOCKED = '刚才这条回复未通过格式或风格检查，改写也没完成，原稿已拦下，可以让我重说一遍或去后台看原因。';
const warnReply = (log, message) => { try { log?.warn?.(message); } catch {} };

// Returning undefined or throwing here makes hub.deliverTurn keep the unchecked original.
// Fail closed: groups stay silent; private chats receive only a safe fixed notice.
export async function checkedReply(request, text, chatId, log) {
  try {
    const result = await request('reply', { text, chatId }, REPLY_RPC_MS);
    if (result && ['passed', 'rewritten'].includes(result.status) && typeof result.text === 'string' && result.text.trim()) return result.text;
    // Accept legacy service text during a rolling upgrade, but never undefined/object/null.
    if (typeof result === 'string' && result.trim()) return result;
    warnReply(log, `[oak-style] reply_blocked chat=${chatId} attempts=${Number(result?.attempts) || 0} reasons=${JSON.stringify(result?.reasons ?? ['校验服务无效结果'])}，未发送原稿，查看 OAK 内部状态后重试`);
  } catch {
    warnReply(log, `[oak-style] reply_transport_failed chat=${chatId} attempts=0 reasons=${JSON.stringify(['校验连接失败或超时'])}，校验连接失败或超过 ${REPLY_RPC_MS} 毫秒，未发送原稿，请稍后重试`);
  }
  return typeof chatId === 'string' && /^private:[A-Za-z0-9_-]{1,128}$/u.test(chatId) ? PRIVATE_REPLY_BLOCKED : null;
}

function messageOf(msg) {
  if (!msg) return undefined;
  const { kind, chatId, groupId, userId, messageId, nickname, text, replyId, atTargets } = msg;
  const mentions = Array.isArray(atTargets) ? atTargets : [];
  const rawMentions = Array.isArray(msg.raw?.message) ? msg.raw.message.filter((part) =>
    part?.type === 'at' && String(part.data?.qq) !== String(msg.raw.self_id ?? '')).map((part) => part.data) : [];
  return { kind, chatId, groupId, userId, messageId, nickname, text, replyId,
    selfId: msg.raw?.self_id,
    atTargets: [...mentions, ...rawMentions].map(({ qq, name }) => ({ qq, name })) };
}

export default {
  id: 'oak-philosophy',
  name: 'OAK QQ 接口',
  version: '1.1.0',
  api: 1,
  async setup(api) {
    const hub = api.core.hub;
    let socket, peer, manifest, retry;
    let disposed = false;
    let selfId = '';
    const serializeMessage = (msg) => {
      const message = messageOf(msg);
      if (/^[1-9]\d{4,11}(?![\s\S])/u.test(String(message?.selfId ?? ''))) selfId = String(message.selfId);
      return message;
    };
    const turnOf = (sessionId) => ({ sessionId, chatId: hub.chatOfSession(sessionId), selfId,
      ownerTurn: hub.turnSendersAllOwner(sessionId) === true, senders: hub.turnSenders?.(sessionId) });
    const request = async (method, data, timeout) => {
      if (!peer) throw new Error('OAK QQ unavailable');
      return peer.call(method, { ...data, owner: api.core.identity.owner() }, timeout);
    };
    const notify = (method, data) => { void request(method, data).catch(() => {}); };

    function open() {
      if (disposed) return Promise.resolve();
      const next = createConnection(process.env.OAK_QQ_SOCKET || SOCKET);
      socket = next;
      let latestPersona;
      const connection = connectPeer(next, async (method, data) => {
        if (method === 'update-persona') {
          if (typeof data?.persona !== 'string' || !data.persona.trim()) throw new Error('Invalid persona update');
          latestPersona = data.persona;
          if (manifest) manifest.persona = latestPersona;
          return true;
        }
        if (method === 'ask') {
          const { system, text, maxTokens, temperature, model, timeoutMs } = data ?? {};
          if (typeof system !== 'string' || typeof text !== 'string' || system.length + text.length > 200_000
              || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 16384) throw new Error('Invalid model request');
          if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000)) throw new Error('Invalid model deadline');
          let timer;
          try {
            const answer = api.ask({ system, text, maxTokens, temperature,
              ...(model && typeof model.provider === 'string' && typeof model.model === 'string' ? { model: { provider: model.provider, model: model.model } } : {}) });
            // Aurabot background ask is text-only but currently has no abort option. Bound the
            // delegation result locally; late completions have no delivery path or side effects.
            return await (timeoutMs === undefined ? answer : Promise.race([answer, new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('OAK rewrite model timed out')), timeoutMs);
            })]));
          } finally { clearTimeout(timer); }
        }
        const { messageId } = data ?? {};
        if (method !== 'quote') throw new Error('Unsupported QQ request');
        const quoted = await api.onebot('get_msg', { message_id: messageId });
        const { group_id, user_id, sender } = quoted ?? {};
        return { group_id, user_id, sender: sender && { user_id: sender.user_id, card: sender.card, nickname: sender.nickname } };
      });
      next.once('close', () => {
        peer = undefined;
        if (!disposed) retry = setTimeout(() => { void open(); }, 1000).unref();
      });
      return new Promise((resolve) => {
        next.once('close', resolve);
        next.once('connect', async () => {
          try {
            const ready = await connection.call('manifest', { owner: api.core.identity.owner() }, 3000);
            if (disposed || next.destroyed) return;
            if (!manifest) register(ready);
            manifest = ready;
            if (latestPersona !== undefined) manifest.persona = latestPersona;
            peer = connection;
            api.log?.info('已连接独立 OAK 服务');
          } catch { next.destroy(); }
          finally { resolve(); }
        });
      });
    }

    function register(spec) {
      api.on('persona', (text) => manifest?.persona ?? text);
      api.on('rules', (text) => manifest ? `${text ?? ''}${manifest.ruleAppendix}` : text);
      api.on('message', (msg) => notify('message', { message: serializeMessage(msg) }));
      api.on('activity', (event) => {
        const { kind, chatId, userId, nickname, messageId, text, reply } = event ?? {};
        notify('activity', { event: { kind, chatId, userId, nickname, messageId, text, reply } });
      });
      api.on('send', (message, { chatId } = {}) => {
        const segments = [].concat(message ?? []).filter(Boolean).map((segment) => ({ type: segment.type,
          ...(segment.type === 'text' ? { data: { text: segment.data?.text } } : {}) }));
        notify('send', { message: segments, info: { chatId } });
      });
      api.on('prompt', async (content, info = {}) => {
        const { chat, sessionId, queryText, prevText, senderId, extraSenders, speakers, msg } = info;
        const textOnly = content.map((block) => block?.type === 'text' ? { type: 'text', text: block.text } : { type: 'image-reference' });
        const turn = sessionId ? turnOf(sessionId) : undefined;
        try {
          const result = await request('prompt', { content: textOnly, turn, info: {
            chat: messageOf(chat), sessionId, queryText, prevText, senderId, extraSenders,
            speakers: Array.isArray(speakers) ? speakers.map((speaker) => typeof speaker === 'object' && speaker !== null
              ? { userId: speaker.userId, qq: speaker.qq } : speaker) : undefined,
            msg: serializeMessage(msg),
          } }, 5000);
          return result?.map((block, index) => block?.type === 'text' ? block : content[index]);
        } catch { return undefined; }
      });
      api.on('group/decide', async (decision, { msg } = {}) => {
        try {
          const { reply, mode, reason } = decision ?? {};
          const result = await request('group/decide', { decision: { reply, mode, reason }, message: serializeMessage(msg) }, 1500);
          if (result) return { ...decision, ...result };
        } catch { return undefined; }
      });
      api.on('reply', (text, { chatId } = {}) => checkedReply(request, text, chatId, api.log));
      api.on('reply/items', items => {
        try { return splitLongItems(items); }
        catch {
          warnReply(api.log, '[oak-long-message] unsplittable citation or control，未发送不完整正文');
          return null;
        }
      });
      for (const command of spec.commands) {
        api.command({ ...command, async run(argument, msg) {
          if (command.selfAuthorized !== true && !api.isOwner(msg?.userId)) return '此命令仅主人可用。';
          try {
            return await request('command', { name: command.name, argument, message: serializeMessage(msg) }, 240_000);
          } catch { return TOOL_UNAVAILABLE.message; }
        } });
      }
      api.tool(({ chat, sessionId, level }) => {
        if (!chat || !sessionId || level === 'chat') return [];
        return spec.tools.map((tool) => api.defineTool({ ...tool,
          render: (_args, value) => [{ type: 'text', text: value?.ok === false ? value.message : JSON.stringify(value ?? {}) }],
          async execute(args) {
            const turn = turnOf(sessionId);
            if (turn.chatId !== chat.chatId) {
              return { ok: false, message: '此轮无权访问 OAK。' };
            }
            try {
              return await request('tool', { turn, where: { chat: messageOf(chat), sessionId, level },
                name: tool.name, args }, 95_000);
            } catch { return TOOL_UNAVAILABLE; }
          },
        }));
      });
      const off = api.dsh?.on?.('session/event', (session, event) => {
        if (!session?.id || event?.type !== 'compaction/summary') return;
        const turn = turnOf(session.id);
        if (!turn.chatId) return;
        const { compactionId, summary } = event.data ?? {};
        notify('compaction', { turn, event: { type: event.type, seq: event.seq, data: { compactionId, summary } } });
      });
      if (typeof off === 'function') api.onDispose(off);
    }

    api.onDispose(() => { disposed = true; clearTimeout(retry); socket?.destroy(); });
    await open();
  },
};
