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
editable.set('compactionSyncArchive', { key: 'compactionSyncArchive', type: 'boolean' });
editable.set('historyCompressDays', { key: 'historyCompressDays', type: 'number', min: 1, max: 30 });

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

const REASONING_EFFORTS = ['', 'low', 'medium', 'high'];

function safeModelConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  if (typeof raw.baseUrl === 'string' && raw.baseUrl.trim()) out.baseUrl = raw.baseUrl.trim();
  if (typeof raw.modelId === 'string' && raw.modelId.trim()) out.modelId = raw.modelId.trim();
  if (REASONING_EFFORTS.includes(raw.reasoningEffort)) out.reasoningEffort = raw.reasoningEffort;
  if (typeof raw.temperature === 'number' && Number.isFinite(raw.temperature) && raw.temperature >= 0 && raw.temperature <= 2) {
    out.temperature = raw.temperature;
  }
  if (Number.isInteger(raw.maxTokens) && raw.maxTokens >= 200 && raw.maxTokens <= 8192) {
    out.maxTokens = raw.maxTokens;
  }
  return out;
}

export function aclClient({ baseUrl, token } = {}) {
  if (!baseUrl || !token) return undefined;
  const parsed = URL.parse(baseUrl);
  if (!parsed || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash
      || !['http:', 'https:'].includes(parsed.protocol) || !['127.0.0.1', 'localhost'].includes(parsed.hostname)) {
    throw new Error('Invalid OAK ACL admin URL');
  }
  const base = parsed.origin;
  const req = async (path, method = 'GET', body) => {
    const response = await fetch(`${base}${path}`, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`ACL HTTP ${response.status}`);
    return response.json();
  };
  return {
    elevate: ({ subjectId, elevatedBits, ttlMinutes, note = '' }) => req('/api/acl/elevate', 'POST', {
      subject_id: subjectId, elevated_bits: elevatedBits, ttl_minutes: ttlMinutes, note,
    }),
    revoke: (subjectId) => req(`/api/acl/${encodeURIComponent(subjectId)}?temp_only=true`, 'DELETE'),
    resolve: (subjectId) => req(`/api/acl/resolve?subject_id=${encodeURIComponent(subjectId)}`),
  };
}

export function extractClient({ baseUrl, token, path = '/api/internal/extract-memories' } = {}) {
  if (!baseUrl || !token) return undefined;
  const parsed = URL.parse(baseUrl);
  if (!parsed || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash
      || !['http:', 'https:'].includes(parsed.protocol) || !['127.0.0.1', 'localhost'].includes(parsed.hostname)) {
    throw new Error('Invalid OAK extract admin URL');
  }
  const base = parsed.origin;
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return async (payload) => {
    const response = await fetch(`${base}${cleanPath}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(75_000),
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) return { ok: false, state: 'failed', errorType: `HTTP_${response.status}`, items: [] };
    const result = await response.json().catch(() => null);
    if (!result || typeof result !== 'object' || !Array.isArray(result.items)) {
      return { ok: false, state: 'invalid', errorType: 'InvalidExtractResponse', items: [] };
    }
    return result;
  };
}

export async function startOakQQ({ socketPath, adminSocketPath, adminGid = process.env.OAK_QQ_ADMIN_GID,
  dataDir, owner, settings, persona, ask,
  acl = aclClient({ baseUrl: process.env.OAK_ACL_ADMIN_URL?.trim(), token: process.env.OAK_ACL_ADMIN_TOKEN?.trim() }),
  extractMemories = extractClient({
    baseUrl: (process.env.OAK_EXTRACT_ADMIN_URL || process.env.OAK_ACL_ADMIN_URL)?.trim(),
    token: (process.env.OAK_EXTRACT_ADMIN_TOKEN || process.env.OAK_ACL_ADMIN_TOKEN)?.trim(),
    path: process.env.OAK_EXTRACT_ADMIN_PATH?.trim() || '/api/internal/extract-memories',
  }),
  modelMode = ask ? 'independent' : 'bridge-fallback', modelId = '',
  modelConfig = {}, envApiKey = '', history, log = console }) {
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
  let authenticated = false;
  const modelKeyPath = join(dataDir, 'model.key');
  const readStoredModelKey = () => {
    try { return readFileSync(modelKeyPath, 'utf8').trim(); } catch (error) {
      if (error.code === 'ENOENT') return '';
      throw error;
    }
  };
  const readStoredConfig = () => {
    try { return JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { owner, settings, history };
    }
  };
  let liveModelConfig = { ...safeModelConfig(modelConfig), ...safeModelConfig(readStoredConfig().model) };
  if (!liveModelConfig.modelId && modelId) liveModelConfig.modelId = modelId;
  let customAsk = ask;
  const resolveKey = () => {
    const stored = readStoredModelKey();
    if (stored) return { key: stored, source: 'console' };
    if (envApiKey) return { key: envApiKey, source: 'systemd-credential' };
    return { key: '', source: 'none' };
  };
  const refreshLiveModel = () => {
    const { key } = resolveKey();
    if (liveModelConfig.baseUrl && liveModelConfig.modelId && key) {
      customAsk = extractionModel({
        baseUrl: liveModelConfig.baseUrl,
        model: liveModelConfig.modelId,
        apiKey: key,
        defaultTemperature: liveModelConfig.temperature,
        defaultMaxTokens: liveModelConfig.maxTokens,
        reasoningEffort: liveModelConfig.reasoningEffort,
      });
      modelMode = 'independent';
      modelId = liveModelConfig.modelId;
    } else if (!ask) {
      customAsk = undefined;
      modelMode = 'bridge-fallback';
      modelId = liveModelConfig.modelId || '';
    }
  };
  if (liveModelConfig.baseUrl && liveModelConfig.modelId && resolveKey().key) refreshLiveModel();
  const publicModelInfo = () => {
    const { key, source } = resolveKey();
    return {
      baseUrl: liveModelConfig.baseUrl || '',
      modelId: liveModelConfig.modelId || modelId || '',
      temperature: liveModelConfig.temperature ?? 0.2,
      maxTokens: liveModelConfig.maxTokens ?? 1200,
      reasoningEffort: liveModelConfig.reasoningEffort ?? '',
      reasoningEfforts: REASONING_EFFORTS,
      hasApiKey: Boolean(key || customAsk),
      keySource: key ? source : (customAsk ? 'injected' : 'none'),
      modelMode,
    };
  };
  const api = {
    dataDir: () => dataDir,
    settings: () => ({ compactionSyncArchive: true, ...engine.defaults, ...settings }),
    log,
    isOwner: (id) => String(id) === owner,
    ...(acl ? { acl } : {}),
    ...(extractMemories ? {
      extractMemories: (payload) => {
        const { key } = resolveKey();
        const modelOverride = (liveModelConfig.baseUrl && liveModelConfig.modelId)
          ? {
            baseUrl: liveModelConfig.baseUrl,
            modelId: liveModelConfig.modelId,
            ...(key ? { apiKey: key } : {}),
            ...(liveModelConfig.temperature === undefined ? {} : { temperature: liveModelConfig.temperature }),
            ...(liveModelConfig.maxTokens === undefined ? {} : { maxTokens: liveModelConfig.maxTokens }),
            ...(liveModelConfig.reasoningEffort ? { reasoningEffort: liveModelConfig.reasoningEffort } : {}),
          }
          : undefined;
        return extractMemories({ ...payload, ...(modelOverride ? { modelOverride } : {}) });
      },
    } : {}),
    ask: (options) => {
      if (customAsk) {
        return customAsk({
          ...options,
          ...(liveModelConfig.temperature === undefined ? {} : { temperature: liveModelConfig.temperature }),
          // timeoutMs identifies the reply editor's explicit deadline/budget.
          // A saved extraction default (VM135: 1200) must not truncate it.
          ...(options.timeoutMs !== undefined || liveModelConfig.maxTokens === undefined ? {} : { maxTokens: liveModelConfig.maxTokens }),
        });
      }
      if (!peer || !authenticated) throw new Error('Channel background model unavailable');
      const { signal, ...wireOptions } = options;
      // Rewrite calls carry their own 60s limit; extraction keeps its existing 90s budget.
      return peer.call('ask', wireOptions, options.timeoutMs ?? 90_000);
    },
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
      turnSenders(id) {
        const turn = scope.getStore()?.turn;
        return turn?.sessionId === id && Array.isArray(turn.senders) ? turn.senders : undefined;
      },
      turnSelfId(id) {
        const turn = scope.getStore()?.turn;
        return turn?.sessionId === id ? turn.selfId : undefined;
      },
      turnSendersAllOwner(id) {
        const turn = scope.getStore()?.turn;
        return turn?.sessionId === id && turn.ownerTurn === true;
      },
    } },
  };
  const historyDir = join(dataDir, 'history');
  mkdirSync(historyDir, { recursive: true, mode: 0o700 });
  const historySettings = () => ({
    ...history,
    ...(Number.isInteger(settings?.historyCompressDays) ? { compressAfterDays: settings.historyCompressDays } : {}),
  });
  await historyModule.setup({ ...api, settings: historySettings, dataDir: () => historyDir });
  const control = engine.setup(api);
  const publicSettings = () => Object.fromEntries([...editable].map(([key, field]) => {
    const fallback = key === 'compactionSyncArchive' ? true
      : key === 'historyCompressDays' ? (Number.isInteger(history?.compressAfterDays) ? history.compressAfterDays : 1)
      : engine.defaults[key];
    const value = key === 'historyCompressDays' ? historySettings().compressAfterDays ?? fallback : api.settings()[key];
    return [key, validSetting(field, value) ? value : fallback];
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
        case 'reply': return (async () => {
          let status;
          const text = await filter('reply', data.text, { chatId: data.chatId, reportStatus: value => { status = value; } });
          if (typeof text !== 'string' || !text.trim()) return { status: 'blocked', attempts: status?.attempts ?? 0,
            reasons: status?.reasons ?? ['回复校验返回无效结果'], message: status?.message ?? '回复校验未通过，未发送原稿。' };
          return { ...(status ?? { status: 'passed', attempts: 0, reasons: [] }), text };
        })();
        case 'command': {
          const command = commands.get(data.name);
          if (!command) throw new Error('Unknown QQ command');
          if (!api.isOwner(data.message?.userId) && command.selfAuthorized !== true) throw new Error('Owner command required');
          if (data.name === '史库' && data.message?.kind !== 'private') return '请在主人私聊中查询跨聊天历史。';
          return command.run(data.argument, data.message);
        }
        case 'tool': {
          const chat = data.where?.chat;
          const id = chat?.kind === 'group' ? chat.groupId : chat?.userId;
          if (!validId(String(id ?? '')) || !['group', 'private'].includes(chat.kind) || chat.chatId !== `${chat.kind}:${id}`
              || data.turn?.chatId !== chat.chatId || data.turn.sessionId !== data.where.sessionId
              || (chat.kind === 'private' && String(id) !== owner && data.name === 'recall_history')) {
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
          case 'overview': {
            const ov = control.overview();
            const chats = (ov.chats || []).map((row) => {
              const cid = String(row.chat_id || '');
              const scopeCategory = cid.startsWith('private:') ? (cid === `private:${owner}` ? 'owner' : 'other')
                : cid.startsWith('group:') ? 'group' : 'other';
              return { ...row, scopeCategory, scopeLabel: scopeCategory === 'owner' ? '所属人' : scopeCategory === 'group' ? '所属组' : '其他' };
            });
            return { connected: authenticated, modelMode, modelId, model: publicModelInfo(),
              settings: publicSettings(), history: historyCounts(), ...ov, chats };
          }
          case 'get-model': return publicModelInfo();
          case 'list-models': {
            const baseUrl = typeof args.baseUrl === 'string' && args.baseUrl.trim() ? args.baseUrl.trim() : (liveModelConfig.baseUrl || '');
            const apiKey = typeof args.apiKey === 'string' && args.apiKey.trim() ? args.apiKey.trim() : resolveKey().key;
            if (!baseUrl) throw new Error('请先填写中转站地址（Base URL）');
            if (!apiKey) throw new Error('请先填写 API 密钥，或确保服务已挂载系统凭据');
            return fetchProviderModels({ baseUrl, apiKey });
          }
          case 'save-model': {
            const baseUrl = typeof args.baseUrl === 'string' ? args.baseUrl.trim() : liveModelConfig.baseUrl || '';
            const nextModelId = typeof args.modelId === 'string' ? args.modelId.trim() : liveModelConfig.modelId || '';
            const temperature = args.temperature === undefined || args.temperature === '' ? (liveModelConfig.temperature ?? 0.2) : Number(args.temperature);
            const maxTokens = args.maxTokens === undefined || args.maxTokens === '' ? (liveModelConfig.maxTokens ?? 1200) : Number(args.maxTokens);
            const reasoningEffort = args.reasoningEffort === undefined ? (liveModelConfig.reasoningEffort ?? '') : args.reasoningEffort;
            if (!REASONING_EFFORTS.includes(reasoningEffort)) throw new Error('不支持的 reasoningEffort 档位');
            if (!baseUrl || !nextModelId) throw new Error('请填写中转站地址（Base URL）与模型 ID');
            if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) throw new Error('temperature 须在 0 到 2 之间');
            if (!Number.isInteger(maxTokens) || maxTokens < 200 || maxTokens > 8192) throw new Error('maxTokens 须为 200 到 8192 的整数');
            if (args.clearKey === true) {
              try { unlinkSync(modelKeyPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
            } else if (typeof args.apiKey === 'string' && args.apiKey.trim()) {
              atomicWrite(modelKeyPath, args.apiKey.trim() + '\n');
            }
            const effectiveKey = resolveKey().key;
            if (!effectiveKey) throw new Error('请提供 API 密钥，或确保服务已挂载系统凭据');
            // Validate URL and build client before persisting
            const candidate = extractionModel({ baseUrl, model: nextModelId, apiKey: effectiveKey,
              defaultTemperature: temperature, defaultMaxTokens: maxTokens, reasoningEffort });
            const cfg = readStoredConfig();
            liveModelConfig = { baseUrl, modelId: nextModelId, temperature, maxTokens, reasoningEffort };
            cfg.model = liveModelConfig;
            atomicWrite(join(dataDir, 'config.json'), JSON.stringify(cfg, null, 2) + '\n');
            customAsk = candidate;
            modelMode = 'independent';
            modelId = nextModelId;
            return publicModelInfo();
          }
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
          case 'delete-pin': return control.deletePin(args.chatId, args.ruleId);
          case 'sync-pins': return control.syncPins(args.chatId, args.ruleIds);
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

export async function fetchProviderModels({ baseUrl, apiKey, timeoutMs = 15_000 }) {
  const url = URL.parse(`${String(baseUrl || '').trim().replace(/\/+$/, '')}/models`);
  if (!url || url.username || url.password || (url.protocol !== 'https:'
      && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))) {
    throw new Error('Invalid OAK channel model URL');
  }
  const response = await fetch(url, {
    method: 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    headers: { Authorization: `Bearer ${apiKey}` },
  }).catch(() => { throw new Error('拉取模型列表失败，请检查 Base URL 或网络'); });
  if (!response.ok) throw new Error(`拉取模型列表 HTTP ${response.status}`);
  const payload = await response.json().catch(() => { throw new Error('厂商模型列表返回了无效 JSON'); });
  const rawList = Array.isArray(payload?.data) ? payload.data : (Array.isArray(payload?.models) ? payload.models : null);
  if (!rawList) throw new Error('厂商未返回标准模型列表（data 数组）');
  const seen = new Set();
  const models = [];
  for (const item of rawList) {
    const id = typeof item === 'string' ? item.trim() : (typeof item?.id === 'string' ? item.id.trim() : '');
    if (!id || id.length > 160 || /[\s\u0000-\u001f\u007f]/u.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push(id);
  }
  models.sort();
  return { ok: true, count: models.length, models };
}

export function extractionModel({ baseUrl, model, apiKey, defaultTemperature, defaultMaxTokens, reasoningEffort = '' }) {
  if (!REASONING_EFFORTS.includes(reasoningEffort)) throw new Error('不支持的 reasoningEffort 档位');
  if (!baseUrl || !model || !apiKey) return undefined;
  const url = URL.parse(`${baseUrl.replace(/\/+$/, '')}/chat/completions`);
  if (!url || url.username || url.password || (url.protocol !== 'https:'
      && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))) {
    throw new Error('Invalid OAK channel model URL');
  }
  return async ({ system, text, maxTokens, temperature, timeoutMs = 60_000, signal }) => {
    const resolvedTemp = temperature ?? defaultTemperature;
    const resolvedMax = maxTokens ?? defaultMaxTokens;
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, max_tokens: resolvedMax, ...(resolvedTemp === undefined ? {} : { temperature: resolvedTemp }),
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        messages: [{ role: 'system', content: system }, { role: 'user', content: text }] }),
    }).catch(() => { throw new Error('OAK channel model request failed'); });
    if (!response.ok) throw new Error(`OAK channel model HTTP ${response.status}`);
    const result = await response.json().catch(() => { throw new Error('OAK channel model returned invalid JSON'); });
    const textResult = result?.choices?.[0]?.message?.content;
    if (typeof textResult !== 'string' || !textResult.trim()) throw new Error('OAK channel model returned no text');
    const usage = result.usage;
    if (usage) console.info(`OAK channel extraction usage input=${Number(usage.prompt_tokens) || 0} cached=${Number(usage.prompt_tokens_details?.cached_tokens) || 0} output=${Number(usage.completion_tokens) || 0}`);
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
  let envApiKey = '';
  let modelConfig = {};
  if (modelUrl !== undefined || configuredModelId !== undefined) {
    const baseUrl = modelUrl?.trim();
    if (!baseUrl || !modelId) throw new Error('Direct OAK channel model requires OAK_QQ_MODEL_URL and OAK_QQ_MODEL_ID');
    envApiKey = readModelKey(process.env) || '';
    if (!envApiKey) throw new Error('Direct OAK channel model requires a non-empty key from OAK_QQ_MODEL_KEY_FILE or OAK_QQ_MODEL_KEY_ENV');
    modelConfig = { baseUrl, modelId };
    ask = extractionModel({ baseUrl, model: modelId, apiKey: envApiKey });
  }
  const config = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'));
  const persona = personaBody(readFileSync(join(dataDir, 'persona.md'), 'utf8'));
  const service = await startOakQQ({ socketPath, adminSocketPath: join(socketPath, '..', 'admin.sock'),
    dataDir, owner: config.owner, settings: config.settings, history: config.history, persona, ask,
    modelConfig, envApiKey, modelMode: ask ? 'independent' : 'bridge-fallback', modelId: modelId || '' });
  process.once('SIGTERM', () => service.close());
  process.once('SIGINT', () => service.close());
}
