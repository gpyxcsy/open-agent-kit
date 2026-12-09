import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, chownSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import engine from './engine.mjs';
import historyModule from './history.mjs';
import { connectPeer } from '../aurabot-modules/oak-philosophy/rpc.mjs';

const validId = (value) => typeof value === 'string' && /^\d{1,128}$/.test(value);

const editable = new Map(engine.settings.filter(({ key }) => [
  'defaultMode', 'halfHourReplyLimit', 'groupDigestMode', 'groupDigestCooldownMin', 'groupDigestTailLines',
  'autoCaptureNotes', 'aiExtractEnabled', 'aiExtractIntervalSec', 'aiExtractMinMessages',
].includes(key)).map((field) => [field.key, field]));

function validSetting(field, value) {
  if (!field) return false;
  if (field.type === 'boolean') return typeof value === 'boolean';
  if (field.type === 'select') return field.options.some((option) => option.value === value);
  return Number.isInteger(value) && value >= field.min && value <= field.max;
}

function atomicWrite(path, contents) {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, contents, { flag: 'wx', mode: 0o600, flush: true });
    renameSync(tmp, path);
  } finally {
    try { unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

const frontMatter = /^(?:\uFEFF)?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u;
const personaBody = (raw) => raw.replace(frontMatter, '').trim();
const versionOf = (text) => createHash('sha256').update(text).digest('hex');

export async function startOakQQ({ socketPath, adminSocketPath, adminGid = process.env.OAK_QQ_ADMIN_GID,
  dataDir, owner, settings, persona, ask, modelMode = ask ? 'independent' : 'bridge-fallback', modelId = '',
  history, log = console }) {
  if (adminGid !== undefined && (!/^[1-9]\d{0,9}$/.test(String(adminGid)) || Number(adminGid) >= 0xFFFFFFFF)) {
    throw new Error('Invalid admin socket group');
  }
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
    ask: ask === undefined ? (options) => {
      if (!peer || !authenticated) throw new Error('QQ background model unavailable');
      return peer.call('ask', options, 90_000);
    } : ask,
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
  const control = engine.setup(api);
  let authenticated = false;
  const publicSettings = () => Object.fromEntries([...editable].map(([key, field]) => {
    const value = api.settings()[key];
    return [key, validSetting(field, value) ? value : engine.defaults[key]];
  }));
  const personaPath = join(dataDir, 'persona.md');
  function readPersona() {
    try { return readFileSync(personaPath, 'utf8'); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return persona;
    }
  }
  const personaResult = (raw) => ({ text: personaBody(raw), version: versionOf(raw) });
  function historyCounts() {
    const { lines, days, months } = historyRoutes.get('/stats')();
    return { lines, days, months };
  }
  const tools = (where) => toolBuilders.flatMap((build) => [].concat(build(where) ?? []));
  const manifest = {
    persona: filterSync('persona', personaBody(readPersona())),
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
        case 'manifest': authenticated = true; return manifest;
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
    socket.once('close', () => { connection = undefined; peer = undefined; authenticated = false; });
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
      const { operation, arguments: args = {} } = data ?? {};
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments');
      if (method === 'console') {
        switch (operation) {
          case 'overview': return { connected: authenticated, modelMode, modelId,
            settings: publicSettings(), history: historyCounts(), ...control.overview() };
          case 'stats': return historyCounts();
          case 'persona': return personaResult(readPersona());
          case 'save-persona': {
            const { text, version } = args;
            if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 128 * 1024 || personaBody(text) !== text.trim()) {
              throw new Error('Invalid persona body');
            }
            const previous = readPersona();
            if (versionOf(previous) !== version) return { ok: false, error: 'conflict', message: '人设版本已更新，请重新读取后再保存。' };
            const header = previous.match(frontMatter)?.[0] ?? '';
            const raw = header + text.trim() + '\n';
            atomicWrite(personaPath, raw);
            persona = text.trim();
            manifest.persona = filterSync('persona', persona);
            if (authenticated) {
              const target = connection;
              try { await peer.call('update-persona', { persona: manifest.persona }, 3000); }
              catch { target.destroy(); } // Reconnect to fetch the committed manifest.
            }
            return personaResult(raw);
          }
          case 'save-settings': {
            const patch = args.settings;
            if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length
                || Object.entries(patch).some(([key, value]) => !validSetting(editable.get(key), value))) {
              throw new Error('Invalid console settings');
            }
            const path = join(dataDir, 'config.json');
            let config;
            try { config = JSON.parse(readFileSync(path, 'utf8')); } catch (error) {
              if (error.code !== 'ENOENT') throw error;
              config = { owner, settings, history };
            }
            config.settings = { ...config.settings, ...patch };
            atomicWrite(path, JSON.stringify(config, null, 2) + '\n');
            settings = { ...settings, ...patch };
            return { settings: publicSettings() };
          }
          case 'extract': return control.extract(args.chatId);
          case 'forget': if (args.confirm !== true) throw new Error('Confirmation required'); break;
          case 'chats': case 'read': case 'compress': break;
          default: throw new Error('Unsupported console operation');
        }
      } else if (method !== 'history' || !['stats', 'chats', 'read', 'forget', 'compress'].includes(operation)) {
        throw new Error('Unsupported OAK history operation');
      }
      return historyRoutes.get('/' + operation)({ method: ['forget', 'compress'].includes(operation) ? 'POST' : 'GET',
        headers: {}, query: args, body: args });
    });
  }) : undefined;
  adminServer?.listen(adminSocketPath, () => {
    if (process.platform === 'win32') return;
    if (adminGid !== undefined) chownSync(adminSocketPath, process.getuid(), Number(adminGid));
    chmodSync(adminSocketPath, adminGid === undefined ? 0o600 : 0o660);
  });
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
  const url = URL.parse(`${baseUrl.replace(/\/+$/, '')}/chat/completions`);
  if (!url || url.username || url.password || (url.protocol !== 'https:'
      && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))) {
    throw new Error('Invalid OAK QQ model URL');
  }
  return async ({ system, text, maxTokens, temperature }) => {
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, max_tokens: maxTokens, ...(temperature === undefined ? {} : { temperature }),
        messages: [{ role: 'system', content: system }, { role: 'user', content: text }] }),
    }).catch(() => { throw new Error('OAK QQ model request failed'); });
    if (!response.ok) throw new Error(`OAK QQ model HTTP ${response.status}`);
    const result = await response.json().catch(() => { throw new Error('OAK QQ model returned invalid JSON'); });
    const textResult = result?.choices?.[0]?.message?.content;
    if (typeof textResult !== 'string' || !textResult.trim()) throw new Error('OAK QQ model returned no text');
    const usage = result.usage;
    if (usage) console.info(`OAK QQ extraction usage input=${Number(usage.prompt_tokens) || 0} cached=${Number(usage.prompt_tokens_details?.cached_tokens) || 0} output=${Number(usage.completion_tokens) || 0}`);
    return textResult;
  };
}

function readModelKey(env) {
  const { OAK_QQ_MODEL_KEY_FILE: keyFile, OAK_QQ_MODEL_KEY_ENV: keyEnv, CREDENTIALS_DIRECTORY: directory } = env;
  if (keyFile === undefined) return keyEnv ? env[keyEnv]?.trim() : undefined;
  if (!keyFile || keyFile === '.' || keyFile.includes('..') || /[/\\:]/u.test(keyFile)) {
    throw new Error('OAK_QQ_MODEL_KEY_FILE must be a plain credential filename');
  }
  if (!directory) throw new Error('CREDENTIALS_DIRECTORY is required with OAK_QQ_MODEL_KEY_FILE');
  try {
    return readFileSync(join(directory, keyFile), 'utf8').trim();
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('OAK_QQ_MODEL_KEY_FILE credential is missing');
    throw new Error('Cannot read OAK_QQ_MODEL_KEY_FILE credential');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { OAK_QQ_DATA_DIR: dataDir, OAK_QQ_SOCKET: socketPath, OAK_QQ_MODEL_URL: modelUrl,
    OAK_QQ_MODEL_ID: configuredModelId } = process.env;
  if (!dataDir || !socketPath) throw new Error('OAK QQ data directory and socket are required');
  const modelId = configuredModelId?.trim();
  let ask;
  if (modelUrl !== undefined || configuredModelId !== undefined) {
    const baseUrl = modelUrl?.trim();
    if (!baseUrl || !modelId) throw new Error('Direct OAK QQ model requires OAK_QQ_MODEL_URL and OAK_QQ_MODEL_ID');
    const apiKey = readModelKey(process.env);
    if (!apiKey) throw new Error('Direct OAK QQ model requires a non-empty key from OAK_QQ_MODEL_KEY_FILE or OAK_QQ_MODEL_KEY_ENV');
    ask = extractionModel({ baseUrl, model: modelId, apiKey });
  }
  const config = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
  const persona = personaBody(readFileSync(join(dataDir, 'persona.md'), 'utf8'));
  const service = await startOakQQ({ socketPath, adminSocketPath: join(socketPath, '..', 'admin.sock'),
    dataDir, owner: config.owner, settings: config.settings, history: config.history, persona, ask,
    modelMode: ask ? 'independent' : 'bridge-fallback', modelId: modelId || '' });
  process.once('SIGTERM', () => service.close());
  process.once('SIGINT', () => service.close());
}
