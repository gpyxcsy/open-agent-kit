import { createConnection } from 'node:net';
import { connectPeer } from './rpc.mjs';

const SOCKET = '/run/oak-qq/bridge.sock';
const TOOL_UNAVAILABLE = { ok: false, message: 'OAK 当前不可用。' };

function messageOf(msg) {
  if (!msg) return undefined;
  const { kind, chatId, groupId, userId, messageId, nickname, text, replyId, atTargets } = msg;
  const mentions = Array.isArray(atTargets) ? atTargets : [];
  const rawMentions = Array.isArray(msg.raw?.message) ? msg.raw.message.filter((part) =>
    part?.type === 'at' && String(part.data?.qq) !== String(msg.raw.self_id ?? '')).map((part) => part.data) : [];
  return { kind, chatId, groupId, userId, messageId, nickname, text, replyId,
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
    const turnOf = (sessionId) => ({ sessionId, chatId: hub.chatOfSession(sessionId),
      ownerTurn: hub.turnSendersAllOwner(sessionId) === true });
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
          const { system, text, maxTokens, temperature, model } = data ?? {};
          if (typeof system !== 'string' || typeof text !== 'string' || system.length + text.length > 200_000
              || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 2400) throw new Error('Invalid model request');
          return api.ask({ system, text, maxTokens, temperature,
            ...(model && typeof model.provider === 'string' && typeof model.model === 'string' ? { model: { provider: model.provider, model: model.model } } : {}) });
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
      api.on('message', (msg) => notify('message', { message: messageOf(msg) }));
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
            msg: messageOf(msg),
          } }, 5000);
          return result?.map((block, index) => block?.type === 'text' ? block : content[index]);
        } catch { return undefined; }
      });
      api.on('group/decide', async (decision, { msg } = {}) => {
        try {
          const { reply, mode, reason } = decision ?? {};
          const result = await request('group/decide', { decision: { reply, mode, reason }, message: messageOf(msg) }, 1500);
          if (result) return { ...decision, ...result };
        } catch { return undefined; }
      });
      api.on('reply', async (text, { chatId } = {}) => {
        try { return await request('reply', { text, chatId }, 1500); } catch { return undefined; }
      });
      for (const command of spec.commands) {
        api.command({ ...command, async run(argument, msg) {
          if (!api.isOwner(msg?.userId)) return '此命令仅主人可用。';
          try {
            return await request('command', { name: command.name, argument, message: messageOf(msg) }, 240_000);
          } catch { return TOOL_UNAVAILABLE.message; }
        } });
      }
      api.tool(({ chat, sessionId, level }) => {
        if (!chat || !sessionId || level === 'chat') return [];
        return spec.tools.map((tool) => api.defineTool({ ...tool,
          render: (_args, value) => [{ type: 'text', text: value?.ok === false ? value.message : JSON.stringify(value ?? {}) }],
          async execute(args) {
            const turn = turnOf(sessionId);
            if (turn.chatId !== chat.chatId || (tool.name !== 'oak_philosophy_search' &&
                !(chat.kind === 'group' ? (tool.name === 'recall_history' || turn.ownerTurn) : api.isOwner(chat.userId)))) {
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
