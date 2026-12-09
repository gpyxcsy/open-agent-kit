import { AsyncLocalStorage } from 'node:async_hooks';
import { chmodSync, readFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import engine from './engine.mjs';
import historyModule from './history.mjs';
import { connectPeer } from '../aurabot-modules/oak-philosophy/rpc.mjs';

const validId = (value) => typeof value === 'string' && /^\d{1,128}$/.test(value);

export async function startOakQQ({ socketPath, adminSocketPath, dataDir, owner, settings, persona, ask, history, log = console }) {
  if (!validId(owner) || !persona.trim()) throw new Error('OAK QQ owner and persona are required');
  const scope = new AsyncLocalStorage();
  const hooks = new Map();
  const commands = new Map();
  const cleanup = [];
  const historyRoutes = new Map();
  const toolBuilders = [];
  const rules = [];
  const listen = (event, handler) => {
    const list = hooks.get(event) ?? [];
    hooks.set(event, [...list, handler]);
    return () => hooks.set(event, (hooks.get(event) ?? []).filter((fn) => fn !== handler));
  };
  const emit = async (event, ...args) => {
    for (const handler of hooks.get(event) ?? []) await handler(...args);
  };
  const filter = async (event, value, ...args) => {
    let result = value;
    for (const handler of hooks.get(event) ?? []) {
      const next = await handler(result, ...args);
      if (next !== undefined) result = next;
      if (result === null) return null;
    }
    return result;
  };
  const filterSync = (event, value) => {
    for (const handler of hooks.get(event) ?? []) value = handler(value) ?? value;
    return value;
  };
  let peer;
  let connection;
  const api = {
    dataDir: () => dataDir,
    settings: () => ({ ...engine.defaults, ...settings }),
    log,
    isOwner: (id) => String(id) === owner,
    ask: ask ?? ((options) => {
      if (!peer) throw new Error('QQ background model unavailable');
      return peer.call('ask', options, 90_000);
    }),
    onebot: (action, { message_id }) => {
      if (action !== 'get_msg' || !scope.getStore()?.peer) throw new Error('Quote lookup unavailable');
      return scope.getStore().peer.call('quote', { messageId: message_id }, 5_000);
    },
    every(ms, run) {
      const timer = setInterval(() => { Promise.resolve(run()).catch(() => log.warn('OAK QQ extraction failed')); }, ms);
      return () => clearInterval(timer);
    },
    on: listen,
    onDispose: (fn) => cleanup.push(fn),
    command: (command) => commands.set(command.name, command),
    tool: (builder) => toolBuilders.push(builder),
    rule: (builder) => rules.push(builder),
    route: (name, handler) => historyRoutes.set(name, handler),
    defineTool: (tool) => tool,
    dsh: { on(event, handler) { return api.on(event, handler); } },
    core: { http: { query: (request) => request.query, body: async (request) => request.body }, hub: {
      chatOfSession(id) {
        const turn = scope.getStore()?.turn;
        return turn?.sessionId === id ? turn.chatId : '';
      },
      turnSendersAllOwner(id) {
        const turn = scope.getStore()?.turn;
        return turn?.sessionId === id && turn.ownerTurn === true;
      },
    } },
  };
  const historyDir = join(dataDir, 'history');
  mkdirSync(historyDir, { recursive: true, mode: 0o700 });
  await historyModule.setup({ ...api, settings: () => ({ ...history }), dataDir: () => historyDir });
  engine.setup(api);
  const tools = (where) => toolBuilders.flatMap((build) => [].concat(build(where) ?? []));
  const manifest = {
    persona: filterSync('persona', persona),
    ruleAppendix: filterSync('rules', '') + '\n' + rules.flatMap((build) => build()).join('\n'),
    commands: [...commands.values()].map(({ run, ...command }) => command),
    tools: tools({ chat: { kind: 'private', chatId: `private:${owner}`, userId: owner },
      level: 'social', sessionId: 'manifest' }).map(({ execute, render, ...tool }) => tool),
  };

  const server = createServer((socket) => {
    if (connection) { socket.destroy(); return; }
    connection = socket;
    peer = connectPeer(socket, (method, data) => scope.run({ peer, turn: data?.turn }, () => {
      if (data?.owner !== owner) throw new Error('OAK QQ owner configuration changed');
      switch (method) {
        case 'manifest': return manifest;
        case 'message': return emit('message', data.message);
        case 'activity': return emit('activity', data.event);
        case 'send': return emit('send', data.message, data.info);
        case 'compaction': return emit('session/event', { id: data.turn.sessionId }, data.event);
        case 'prompt': return filter('prompt', data.content, data.info);
        case 'group/decide': return filter('group/decide', data.decision, { msg: data.message });
        case 'reply': return filter('reply', data.text, { chatId: data.chatId });
        case 'command': {
          const command = commands.get(data.name);
          if (!command) throw new Error('Unknown QQ command');
          if (!api.isOwner(data.message?.userId)) throw new Error('Owner command required');
          if (data.name === '史库' && data.message?.kind !== 'private') return '请在主人私聊中查询跨聊天历史。';
          return command.run(data.argument, data.message);
        }
        case 'tool': {
          const chat = data.where?.chat;
          const id = chat?.kind === 'group' ? chat.groupId : chat?.userId;
          if (!validId(String(id ?? '')) || chat.chatId !== `${chat.kind}:${id}`
              || data.turn?.chatId !== chat.chatId || (chat.kind !== 'group' && String(id) !== owner && data.name !== 'oak_philosophy_search')) {
            throw new Error('Invalid OAK QQ chat scope');
          }
          const tool = tools(data.where).find(({ name }) => name === data.name);
          if (!tool) throw new Error('Unknown QQ tool');
          return tool.execute(data.args);
        }
        default: throw new Error('Unknown OAK QQ method');
      }
    }));
    socket.once('close', () => { connection = undefined; peer = undefined; });
  });
  server.listen(socketPath, () => {
    if (process.platform !== 'win32') chmodSync(socketPath, 0o660);
    log.info('OAK QQ listening');
  });
  const adminConnections = new Set();
  const adminServer = adminSocketPath ? createServer((socket) => {
    adminConnections.add(socket);
    socket.once('close', () => adminConnections.delete(socket));
    connectPeer(socket, async (method, data) => {
      if (method !== 'history' || !['stats', 'chats', 'read', 'forget', 'compress'].includes(data?.operation)) {
        throw new Error('Unsupported OAK history operation');
      }
      const handler = historyRoutes.get('/' + data.operation);
      return handler({ method: ['forget', 'compress'].includes(data.operation) ? 'POST' : 'GET',
        headers: {}, query: data.arguments ?? {}, body: data.arguments ?? {} });
    });
  }) : undefined;
  adminServer?.listen(adminSocketPath, () => { if (process.platform !== 'win32') chmodSync(adminSocketPath, 0o600); });
  server.once('close', () => { for (const fn of cleanup) fn(); });
  return { server, adminServer, close() {
    connection?.destroy();
    for (const socket of adminConnections) socket.destroy();
    adminServer?.close();
    server.close();
  } };
}

export function extractionModel({ baseUrl, model, apiKey }) {
  if (!baseUrl || !model || !apiKey) return undefined;
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}/chat/completions`);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) {
    throw new Error('Invalid OAK QQ model URL');
  }
  return async ({ system, text, maxTokens, temperature }) => {
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, max_tokens: maxTokens, temperature,
        messages: [{ role: 'system', content: system }, { role: 'user', content: text }] }),
    });
    if (!response.ok) throw new Error(`OAK QQ model HTTP ${response.status}`);
    const result = await response.json();
    const textResult = result.choices?.[0]?.message?.content;
    if (typeof textResult !== 'string') throw new Error('OAK QQ model returned no text');
    const usage = result.usage;
    if (usage) console.info(`OAK QQ extraction usage input=${Number(usage.prompt_tokens) || 0} cached=${Number(usage.prompt_tokens_details?.cached_tokens) || 0} output=${Number(usage.completion_tokens) || 0}`);
    return textResult;
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { OAK_QQ_DATA_DIR: dataDir, OAK_QQ_SOCKET: socketPath, OAK_QQ_MODEL_KEY_ENV: keyEnv } = process.env;
  if (!dataDir || !socketPath) throw new Error('OAK QQ data directory and socket are required');
  const config = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
  const persona = readFileSync(join(dataDir, 'persona.md'), 'utf8').replace(/^(?:\uFEFF)?---\r?\n[\s\S]*?\r?\n---\r?\n?/u, '').trim();
  const ask = extractionModel({ baseUrl: process.env.OAK_QQ_MODEL_URL, model: process.env.OAK_QQ_MODEL_ID,
    apiKey: keyEnv ? process.env[keyEnv] : undefined });
  const service = await startOakQQ({ socketPath, adminSocketPath: join(socketPath, '..', 'admin.sock'),
    dataDir, owner: config.owner, settings: config.settings, history: config.history, persona, ask });
  process.once('SIGTERM', () => service.close());
  process.once('SIGINT', () => service.close());
}
