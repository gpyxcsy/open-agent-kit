import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createConnection, createServer as createNetServer } from 'node:net';
import { connectPeer } from '../deploy/vm2-dsh/aurabot-modules/oak-philosophy/rpc.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import adapter, { checkedReply, REPLY_RPC_MS } from '../deploy/vm2-dsh/aurabot-modules/oak-philosophy/index.mjs';
import { extractionModel, fetchProviderModels, startOakQQ } from '../deploy/vm2-dsh/oak-qq/service.mjs';
import { DatabaseSync } from 'node:sqlite';

const owner = '10001';
const dm = { kind: 'private', chatId: `private:${owner}`, userId: owner };
const group = { kind: 'group', chatId: 'group:20001', groupId: '20001', userId: owner };

function fakeHost() {
  const hooks = new Map(), commands = new Map(), listeners = new Map();
  const cleanup = [];
  let factory;
  const current = { owner: true, chatId: group.chatId };
  const api = {
    core: { identity: { owner: () => owner }, hub: { chatOfSession: () => current.chatId,
      turnSenders: () => current.senders, turnSendersAllOwner: () => current.owner } },
    isOwner: (id) => id === owner,
    on: (name, fn) => hooks.set(name, fn),
    onDispose: (fn) => cleanup.push(fn),
    command: (c) => commands.set(c.name, c),
    tool: (fn) => { factory = fn; }, defineTool: (tool) => tool,
    dsh: { on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name); } },
    onebot: async () => ({ group_id: '20001', sender: { user_id: '10002', nickname: '同群引用' } }),
    ask: async ({ system, text, maxTokens }) => {
      assert.match(system, /OAK 长期记忆秘书/);
      assert.match(text, /测试提炼事实/);
      assert.equal(maxTokens, 1200);
      return '[]';
    },
    log: { info() {} },
    dataDir() { throw new Error('Adapter must not persist OAK data'); },
    settings() { throw new Error('Adapter must not read OAK credentials'); },
  };
  return { api, hooks, commands, listeners, current,
    tools: (chat, level = 'social') => factory({ chat, level, sessionId: 'test-session' }),
    close: () => cleanup.forEach((fn) => fn()) };
}

test('extractClient calls unified /api/internal/extract-memories endpoint and returns redacted errorType on failure', async (t) => {
  let mode = 'ok';
  const calls = [];
  const srv = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    calls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
    if (mode === 'fail') {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, secret: 'should-not-leak' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true, state: 'done', errorType: '',
      items: [{
        content: '[2026-12-22] 主人(10001)规定群里讨论必须讲依据',
        category: 'rule', importance: 0.95, pinned: true, sourceSeq: 1,
      }],
    }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const { extractClient } = await import('../deploy/vm2-dsh/oak-qq/service.mjs');
  const extractMemories = extractClient({ baseUrl: `http://127.0.0.1:${srv.address().port}`, token: 'bridge-tok' });
  const ok = await extractMemories({ channel: 'qq', chatKind: 'group', dateLabel: '2026-12-22', timeLabel: '12:00', events: [{ seq: 1, text: 'hi' }] });
  assert.equal(ok.ok, true);
  assert.equal(ok.items.length, 1);
  assert.equal(calls.at(-1).url, '/api/internal/extract-memories');
  assert.equal(calls.at(-1).auth, 'Bearer bridge-tok');
  mode = 'fail';
  const failed = await extractMemories({ channel: 'qq', chatKind: 'group', dateLabel: '2026-12-22', timeLabel: '12:00', events: [] });
  assert.equal(failed.ok, false);
  assert.equal(failed.errorType, 'HTTP_502');
  assert.equal(JSON.stringify(failed).includes('should-not-leak'), false);
});

test('fetchProviderModels pulls sorted unique ids from /models and rejects malformed responses', async (t) => {
  const srv = createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer test-key-123');
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.3-astra' }, { id: 'gpt-6.2-sol' }, { id: 'bad id' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ invalid: true }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const ok = await fetchProviderModels({ baseUrl: `${base}/v1`, apiKey: 'test-key-123' });
  assert.deepEqual(ok, { ok: true, count: 2, models: ['gpt-6.2-sol', 'gpt-6.3-astra'] });
  await assert.rejects(() => fetchProviderModels({ baseUrl: `${base}/bad`, apiKey: 'test-key-123' }), /标准模型列表/);
});

test('adapter never returns undefined or throws into hub original-draft fallback on RPC failure', async () => {
  assert.equal(REPLY_RPC_MS, 165_000);
  const logs = [];
  const log = { warn: message => logs.push(message) };
  for (const result of [undefined, null, {}, 42, '', { status: 'passed' }, { status: 'rewritten', text: '' },
    { status: 'blocked', attempts: 3, reasons: ['精确失败原因'] }]) {
    assert.equal(await checkedReply(async (method, data, timeout) => {
      assert.equal(method, 'reply'); assert.equal(timeout, REPLY_RPC_MS); assert.equal(data.text, 'unchecked draft'); return result;
    }, 'unchecked draft', group.chatId, log), null);
  }
  assert.match(logs.join(' '), /精确失败原因/);
  for (const error of [new Error('timeout'), new Error('connection closed')]) {
    assert.equal(await checkedReply(async () => { throw error; }, 'draft', group.chatId, log), null);
    assert.equal(await checkedReply(async () => { throw error; }, 'draft', group.chatId, { warn() { throw new Error('bad logger'); } }), null);
  }
  assert.match(logs.join(' '), /reply_transport_failed/);
  assert.doesNotMatch(logs.join(' '), /unchecked draft/);
  assert.equal(await checkedReply(async () => ({ status: 'rewritten', text: 'checked final' }), 'draft', group.chatId, log), 'checked final');
  assert.equal(await checkedReply(async () => 'legacy checked final', 'draft', group.chatId, log), 'legacy checked final');
});

test('private failures return only a short visible notice while group failures stay null', async () => {
  const notice = '刚才这条回复未通过格式或风格检查，改写也没完成，原稿已拦下，可以让我重说一遍或去后台看原因。';
  const logs = [];
  for (const request of [async () => ({ status: 'blocked', attempts: 2, reasons: ['改写调用超时'] }),
    async () => { throw new Error('secret raw text'); }]) {
    assert.equal(await checkedReply(request, '违规原稿', dm.chatId, { warn: value => logs.push(value) }), notice);
    assert.equal(await checkedReply(request, '违规原稿', group.chatId), null);
    assert.equal(await checkedReply(request, '违规原稿', undefined), null);
  }
  assert.ok(notice.length < 100); assert.doesNotMatch(logs.join(' '), /违规原稿|secret raw text/);
  assert.match(logs.join(' '), /chat=private:10001.*attempts=2.*改写调用超时/u);
  assert.match(logs.join(' '), /reply_transport_failed.*attempts=0.*reasons=/u);
});

test('adapter background ask accepts 45s and 60s deadlines and rejects invalid bounds', async t => {
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\oak-deadline-${process.pid}` : join(tmpdir(), `oak-deadline-${process.pid}.sock`);
  const previous = process.env.OAK_QQ_SOCKET;
  process.env.OAK_QQ_SOCKET = socketPath;
  let peer;
  let connection;
  const server = createNetServer(socket => {
    connection = socket;
    peer = connectPeer(socket, method => {
      assert.equal(method, 'manifest');
      return { persona: '测试人设', ruleAppendix: '', commands: [], tools: [] };
    });
  });
  server.listen(socketPath); await once(server, 'listening');
  const host = fakeHost();
  let calls = 0;
  host.api.ask = async () => { calls++; return '校对正文。'; };
  t.after(async () => {
    host.close(); connection?.destroy();
    await new Promise(resolve => server.close(resolve));
    if (previous === undefined) delete process.env.OAK_QQ_SOCKET; else process.env.OAK_QQ_SOCKET = previous;
  });
  await adapter.setup(host.api);
  const request = { system: '纯文本校对器', text: '正文。', maxTokens: 2400 };
  for (const timeoutMs of [45_000, 60_000]) {
    assert.equal(await peer.call('ask', { ...request, timeoutMs }), '校对正文。');
  }
  for (const timeoutMs of [0, -1, 60_001, 45_000.5, '45000']) {
    await assert.rejects(peer.call('ask', { ...request, timeoutMs }), /RPC failed/);
  }
  for (const maxTokens of [1, 2400, 8192, 16384]) {
    assert.equal(await peer.call('ask', { ...request, maxTokens }), '校对正文。');
  }
  for (const maxTokens of [0, -1, 16385, 2400.5, '2400']) {
    await assert.rejects(peer.call('ask', { ...request, maxTokens }), /RPC failed/);
  }
  assert.equal(calls, 6);
});

test('QQ adapter preserves behavior over a separate OAK process boundary without local data or credentials', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'oak-bridge-'));
  const dataDir = join(root, 'oak'); mkdirSync(dataDir);
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\oak-test-${process.pid}` : join(root, 'bridge.sock');
  const adminSocketPath = process.platform === 'win32' ? `\\\\.\\pipe\\oak-admin-test-${process.pid}` : join(root, 'admin.sock');
  const previous = process.env.OAK_QQ_SOCKET;
  process.env.OAK_QQ_SOCKET = socketPath;
  const modeAclRows = new Map();
  const calls = [];
  const mcp = createServer(async (req, res) => {
    let text = ''; for await (const part of req) text += part;
    const request = JSON.parse(text); calls.push({ headers: req.headers, request });
    const stored = request.params.name === 'memory_remember';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { structuredContent: stored
      ? { decision: 'stored', memory_id: 'test-memory' }
      : { decision: 'recalled', items: [{ memory_id: 'test-memory', content: '已确认的测试记忆', zone: request.params.arguments.zone || 'personal', pinned: true }] } } }));
  });
  mcp.listen(0, '127.0.0.1'); await once(mcp, 'listening');
  const service = await startOakQQ({ socketPath, adminSocketPath, dataDir, owner, persona: '独立 OAK 人设',
    acl: { resolve: async (subjectId) => modeAclRows.get(subjectId) ?? { effective_bits: '---' } },
    settings: { aiExtractEnabled: true, mcpUrl: `http://127.0.0.1:${mcp.address().port}/mcp`, mcpToken: 'synthetic-test-token' },
    log: { info() {}, warn() {} } });
  await once(service.server, 'listening');
  const host = fakeHost();
  t.after(async () => {
    const closed = once(service.server, 'close');
    host.close(); service.close(); mcp.closeAllConnections();
    await new Promise((resolve) => mcp.close(resolve));
    await closed;
    if (previous === undefined) delete process.env.OAK_QQ_SOCKET; else process.env.OAK_QQ_SOCKET = previous;
    rmSync(root, { force: true, recursive: true });
  });
  await adapter.setup(host.api);
  const registeredCommands = [...new Map([...host.commands.values()].map((command) => [command.name, command])).values()];
  const selfAuthorizedCommands = registeredCommands.filter((command) => command.selfAuthorized === true).map(({ name }) => name);
  assert.deepEqual(selfAuthorizedCommands, ['日常', '严肃', '模式']);
  assert.equal(registeredCommands.length, 15);
  for (const command of registeredCommands.filter(({ name }) => !['日常', '严肃', '模式'].includes(name))) {
    assert.notEqual(command.selfAuthorized, true, `${command.name} must remain owner-only`);
  }
  assert.match(host.hooks.get('persona')('upstream'), /独立 OAK 人设/);
  assert.doesNotMatch(host.hooks.get('persona')('upstream'), /upstream/);
  assert.match(await host.commands.get('严肃').run('', group), /严肃/);
  const modeVisitor = { ...group, userId: '3976028' };
  host.current.owner = false;
  assert.match(await host.commands.get('严肃').run('', modeVisitor), /仅主人或已获/u);
  modeAclRows.set('qq:3976028', { elevated: true, elevated_bits: 'rw-', elevated_until: new Date(Date.now() + 600_000).toISOString(), effective_bits: 'rw-' });
  assert.match(await host.commands.get('严肃').run('', modeVisitor), /严肃/);
  assert.match(await host.commands.get('日常').run('', modeVisitor), /切换模式太快/u);
  assert.match(await host.commands.get('模式').run('', modeVisitor), /serious|casual/u);
  assert.equal((await host.commands.get('反驳').run('不应放行', modeVisitor)), '此命令仅主人可用。');
  assert.equal(await host.commands.get('授权').run('10002 rw- 30', modeVisitor), '此命令仅主人可用。');
  host.current.owner = true;
  const rewriteCalls = [];
  const extractionAsk = host.api.ask;
  host.api.ask = async options => {
    assert.match(options.system, /纯文本风格校对器/);
    const input = JSON.parse(options.text); rewriteCalls.push(input);
    return rewriteCalls.length === 1 ? '这并不意味着所有结论都错；具体依据。' : '无法据此断定“所有结论都错”：具体依据。';
  };
  assert.equal(await host.hooks.get('reply')('保留事实：仍有分号。', { chatId: group.chatId }), '保留事实，仍有分号。');
  assert.equal(rewriteCalls.length, 0, 'punctuation correction must stay local');
  assert.equal(await host.hooks.get('reply')('但这并不代表所有结论都错：具体依据。', { chatId: group.chatId }), '无法据此断定所有结论都错，具体依据。');
  assert.equal(rewriteCalls.length, 2);
  assert.match(rewriteCalls[0].reasons.join(' '), /但这并不代表/);
  assert.match(rewriteCalls[1].reasons.join(' '), /这并不意味着/);
  assert.equal(await host.hooks.get('reply')('原样通过。', { chatId: group.chatId }), '原样通过。');
  for (const range of ['－', '-', '–']) {
    const legal = `马克思·恩格斯讨论生产、交换[E1]。\nE1 —— 马克思、莫里斯·拉沙特尔，《资本论》，第433${range}434页。`;
    assert.equal(await host.hooks.get('reply')(legal, { chatId: group.chatId }), legal);
  }
  assert.equal(rewriteCalls.length, 2, 'legal punctuation must not invoke the background model');
  const longPunctuation = '具体条件：不能提供密码；“事实”(补充).'.repeat(150);
  assert.ok(longPunctuation.length >= 3000);
  assert.equal(await host.hooks.get('reply')(longPunctuation, { chatId: group.chatId }), '具体条件，不能提供密码。事实，补充。'.repeat(150));
  assert.equal(rewriteCalls.length, 2);
  const localParagraphs = ['原样分析。'.repeat(140), '事实依据。'.repeat(140), '但这并不代表所有结论都错。', '具体关系。'.repeat(140), '适用条件。'.repeat(140)];
  localParagraphs[4] += '附'.repeat(3000 - localParagraphs.join('\n\n').length);
  let localCalls = 0;
  host.api.ask = async options => {
    localCalls++; const input = JSON.parse(options.text);
    assert.equal(input.original, localParagraphs[2]); assert.ok(input.original.length < 500);
    return '无法据此断定“所有结论都错”。';
  };
  const localFinal = await host.hooks.get('reply')(localParagraphs.join('\n\n'), { chatId: group.chatId });
  assert.equal(localCalls, 1);
  assert.equal(localFinal, localParagraphs.map((text, index) => index === 2 ? '无法据此断定所有结论都错。' : text).join('\n\n'));
  const longItems = host.hooks.get('reply/items')([{ kind: 'text', value: '长正文。'.repeat(1000), replyTo: '1' }]);
  assert.equal(longItems.map(item => item.value).join(''), '长正文。'.repeat(1000));
  assert.ok(longItems.every(item => item.value.length <= 1200));
  assert.equal(longItems[0].replyTo, '1');
  assert.ok(longItems.slice(1).every(item => !item.replyTo));
  assert.equal(host.hooks.get('reply/items')([{ kind: 'text', value: '正文\nE1 —— ' + '源'.repeat(1300) }]), null);
  host.api.ask = async () => undefined;
  assert.equal(await host.hooks.get('reply')('保留事实：但这并不代表没问题。', { chatId: group.chatId }), null);
  assert.match(await host.hooks.get('reply')('但这并不代表没问题。', { chatId: dm.chatId }), /原稿已拦下.*重说一遍/);
  host.api.ask = extractionAsk;
  assert.match(await host.commands.get('反驳').run('引用论点', { ...group, replyId: '1' }), /已记录/);
  // Re-issuing /反驳 for the same targetQQ deduplicates instead of stacking duplicate directives,
  // and mentioning that targetQQ activates explicit rebuttal prompt forbidding [沉默]!
  assert.match(await host.commands.get('反驳').run('', { ...group, atTargets: [{ qq: '10002', name: '同群引用' }] }), /已记录/);
  assert.match(await host.commands.get('模式').run('', group), /serious.*1 项/);
  const targetTurn = await host.hooks.get('prompt')([{ type: 'text', text: '测试闲聊猜测' }],
    { chat: group, sessionId: 'test-session', queryText: '测试闲聊猜测', senderId: '10002' });
  assert.match(targetTurn.at(-1).text, /本轮触发反驳执行 · 禁止回 \[沉默\]/);
  assert.match(await host.commands.get('记住').run('测试事实', dm), /已深度/);
  assert.equal(calls.at(-1).headers['x-user-id'], owner);
  assert.equal(calls.at(-1).headers.authorization, 'Bearer synthetic-test-token');
  host.current.chatId = dm.chatId;
  const image = { type: 'image', attachment: { secret: 'must-stay-local' } };
  const result = await host.hooks.get('prompt')([{ type: 'text', text: '之前的事情' }, image],
    { chat: dm, sessionId: 'test-session', queryText: '之前的事情', senderId: owner });
  assert.equal(result[1], image);
  assert.match(result.at(-1).text, /测试记忆/);
  const defs = host.tools(group);
  host.current.chatId = group.chatId; host.current.owner = false;
  const before = calls.length;
  assert.equal((await defs.find((tool) => tool.name === 'oak_memory_recall').execute({ query: 'test' })).ok, false);
  assert.equal(calls.length, before);
  host.current.owner = true;
  assert.equal((await defs.find((tool) => tool.name === 'oak_memory_recall').execute({ query: 'test' })).ok, true);
  assert.equal(calls.at(-1).headers['x-user-id'], 'group-20001');
  assert.equal(calls.at(-1).request.params.arguments.zone, 'group');
  assert.deepEqual(host.tools(group, 'chat'), []);
  const forbidden = await host.commands.get('记住').run('不能存', { ...dm, userId: '10002' });
  assert.match(forbidden, /仅主人/);
  host.hooks.get('message')({ ...dm, text: '测试提炼事实：我的电脑用于工作', messageId: 'synthetic-extract' });
  assert.match(await host.commands.get('提炼').run('', dm), /完成提炼并写入 0 条/);
  assert.match(await host.commands.get('史库').run('', group), /主人私聊/);
  host.current.owner = false;
  assert.equal((await defs.find((tool) => tool.name === 'recall_history').execute({ day: '1900-01-01' })).ok, true);
  const visitor = { kind: 'private', userId: '10002', chatId: 'private:10002' };
  host.current.chatId = visitor.chatId;
  const visitorTools = host.tools(visitor);
  assert.equal((await visitorTools.find((tool) => tool.name === 'oak_philosophy_search').execute({ query: 'test' })).ok, true);
  assert.equal(calls.at(-1).headers['x-user-id'], 'qq-10002');
  assert.equal((await visitorTools.find((tool) => tool.name === 'recall_history').execute({ day: '2026-01-01' })).ok, false);
  const adminSocket = createConnection(adminSocketPath);
  const admin = connectPeer(adminSocket, () => { throw new Error('No callbacks'); });
  await once(adminSocket, 'connect');
  const stats = await admin.call('history', { operation: 'stats' });
  assert.equal(typeof stats.lines, 'number');
  assert.equal((await admin.call('history', { operation: 'forget', arguments: { chatId: 'private:synthetic' } })).ok, true);
  await assert.rejects(admin.call('history', { operation: 'inject', arguments: {} }));
  const call = (operation, args = {}) => admin.call('console', { operation, arguments: args });
  assert.match(await host.commands.get('记住').run('[人物画像] 学生(10002) 喜欢数学', group), /已深度/);
  const overview = await call('overview');
  assert.equal(overview.connected, true);
  assert.equal(overview.replyGate[group.chatId].status, 'blocked');
  assert.equal(overview.replyGate[group.chatId].attempts, 2);
  assert.match(overview.replyGate[group.chatId].reasons.join(' '), /完整正文/);
  assert.match(overview.replyGate[group.chatId].message, /未发送原稿/);
  assert.doesNotMatch(JSON.stringify(overview.replyGate), /保留事实|原样通过/);
  assert.equal(overview.modelMode, 'bridge-fallback');
  assert.equal(overview.modelId, '');
  assert.deepEqual(overview.history, { lines: stats.lines, days: stats.days, months: stats.months });
  assert.deepEqual(await call('stats'), overview.history);
  assert.equal(overview.chats.find((row) => row.chat_id === dm.chatId).pending, 0);
  assert.equal(overview.telemetry.extractionAttempts, 1);
  assert.equal(overview.states[group.chatId].mode, 'serious');
  assert.deepEqual(overview.profiles, [{ chat_id: group.chatId, speaker_name: '学生', content: '[人物画像] 学生(10002) 喜欢数学' }]);
  assert.doesNotMatch(JSON.stringify(overview), /synthetic-test-token|mcpToken|mcpUrl|dbPath|测试提炼事实/);
  assert.match(await host.commands.get('记住').run('群里测试规则', group), /已深度/);
  assert.deepEqual((await call('overview')).pins, [{ chat_id: group.chatId, rule_id: 'test-memory', content: '群里测试规则' }]);
  assert.deepEqual(await call('delete-pin', { chatId: group.chatId, ruleId: 'test-memory' }), { ok: true, deleted: 1 });
  assert.deepEqual((await call('overview')).pins, []);
  // Re-record and verify sync-pins removes stale shadow rows
  assert.match(await host.commands.get('记住').run('群里测试规则', group), /已深度/);
  assert.deepEqual(await call('sync-pins', { chatId: group.chatId, ruleIds: [] }), { ok: true, deleted: 1, remaining: 0 });
  assert.deepEqual((await call('overview')).pins, []);
  const initial = await call('persona');
  assert.equal(initial.text, '独立 OAK 人设');
  const saves = await Promise.all(['新版人设', '另一新版'].map((text) => call('save-persona', { text, version: initial.version })));
  assert.equal(saves.filter((row) => row.error === 'conflict').length, 1);
  const saved = saves.find((row) => row.version);
  assert.deepEqual(await call('persona'), saved);
  assert.equal(readFileSync(join(dataDir, 'persona.md'), 'utf8'), saved.text + '\n');
  assert.ok(host.hooks.get('persona')('upstream').startsWith(saved.text + '\n'));
  assert.doesNotMatch(host.hooks.get('persona')('upstream'), /独立 OAK 人设/);
  const fixture = { owner, settings: { mcpToken: 'fixture-only' }, history: { privateList: owner } };
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify(fixture));
  await assert.rejects(call('save-settings', { settings: { mcpToken: 'invalid' } }));
  await assert.rejects(call('save-settings', { settings: { aiExtractIntervalSec: -1 } }));
  assert.equal((await call('save-settings', { settings: { aiExtractEnabled: false, compactionSyncArchive: false, historyCompressDays: 3 } })).settings.compactionSyncArchive, false);
  assert.equal((await call('overview')).settings.historyCompressDays, 3);
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, 'config.json'))), { ...fixture, settings: { ...fixture.settings, aiExtractEnabled: false, compactionSyncArchive: false, historyCompressDays: 3 } });
  assert.deepEqual(await call('extract', { chatId: dm.chatId }), { state: 'disabled', written: 0 });
  await assert.rejects(call('extract', { chatId: visitor.chatId }));
  host.hooks.get('activity')({ ...dm, kind: 'in', text: '私聊历史样本' });
  await host.commands.get('模式').run('', dm);
  assert.ok((await call('chats')).chats.some((c) => c.chatId === dm.chatId));
  await assert.rejects(call('forget', { chatId: dm.chatId, confirm: 'true' }));
  assert.equal((await call('read', { chatId: dm.chatId })).lines.at(-1).text, '私聊历史样本');
  assert.equal((await call('compress')).ok, true);
  assert.equal((await call('forget', { chatId: dm.chatId, confirm: true })).ok, true);
  assert.deepEqual((await call('read', { chatId: dm.chatId })).lines, []);
  if (process.platform !== 'win32') {
    assert.equal(statSync(socketPath).mode & 0o777, 0o660);
    assert.equal(statSync(adminSocketPath).mode & 0o777, process.env.OAK_QQ_ADMIN_GID ? 0o660 : 0o600);
    assert.equal(statSync(join(dataDir, 'persona.md')).mode & 0o777, 0o600);
  }
  adminSocket.destroy();
  assert.ok(readdirSync(dataDir).includes('state.json'));
  assert.ok(readdirSync(dataDir).includes('extract_queue.sqlite'));
});

test('independent extractionModel handles AI extraction and history compression without calling QQ ask RPC', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'oak-direct-model-'));
  const dataDir = join(root, 'oak'); mkdirSync(dataDir);
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\oak-direct-${process.pid}` : join(root, 'bridge.sock');
  const adminSocketPath = process.platform === 'win32' ? `\\\\.\\pipe\\oak-direct-admin-${process.pid}` : join(root, 'admin.sock');
  const previous = process.env.OAK_QQ_SOCKET;
  process.env.OAK_QQ_SOCKET = socketPath;
  const modelCalls = [];
  const llm = createServer(async (req, res) => {
    let text = ''; for await (const part of req) text += part;
    const body = JSON.parse(text);
    modelCalls.push({ auth: req.headers.authorization, body });
    const isExtract = body.messages[0].content.includes('OAK 长期记忆秘书');
    const isRewrite = body.messages[0].content.includes('纯文本风格校对器');
    const content = isExtract ? '[]' : isRewrite ? JSON.parse(body.messages[1].content).original.replace('但这并不代表', '无法据此断定').replace('：', '，') : '直接模型压缩摘要';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 100, completion_tokens: 12 },
    }));
  });
  llm.listen(0, '127.0.0.1'); await once(llm, 'listening');
  const ask = extractionModel({ baseUrl: `http://127.0.0.1:${llm.address().port}/v1`, model: 'gpt-6.2-sol', apiKey: 'synthetic-direct-key' });
  const service = await startOakQQ({
    socketPath, adminSocketPath, dataDir, owner, persona: '独立人设', ask,
    modelMode: 'independent', modelId: 'gpt-6.2-sol',
    settings: { aiExtractEnabled: true, mcpUrl: 'http://127.0.0.1:1/mcp', mcpToken: 'unused' },
    history: { enabled: true, compressAfterDays: 1, privateList: owner },
    log: { info() {}, warn() {} },
  });
  await once(service.server, 'listening');
  const host = fakeHost();
  let rpcAskCalled = false;
  host.api.ask = async () => { rpcAskCalled = true; throw new Error('Must not call QQ ask RPC'); };
  t.after(async () => {
    const closed = once(service.server, 'close');
    host.close(); service.close(); llm.closeAllConnections();
    await new Promise((resolve) => llm.close(resolve));
    await closed;
    if (previous === undefined) delete process.env.OAK_QQ_SOCKET; else process.env.OAK_QQ_SOCKET = previous;
    rmSync(root, { force: true, recursive: true });
  });
  await adapter.setup(host.api);
  host.hooks.get('message')({ ...dm, text: '独立模型提炼测试：我喜欢用独立模型', messageId: 'direct-1' });
  const oldDay = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
  const vault = new DatabaseSync(join(dataDir, 'history', 'vault.sqlite'));
  try {
    vault.prepare('INSERT INTO vault_lines(t,chatId,day,dir,who,uid,text) VALUES(?,?,?,?,?,?,?)')
      .run(Date.now() - 2 * 86_400_000, dm.chatId, oldDay, 'in', '主人', owner, '前天聊到的历史内容');
  } finally { vault.close(); }
  const adminSocket = createConnection(adminSocketPath);
  const admin = connectPeer(adminSocket, () => { throw new Error('No callbacks'); });
  await once(adminSocket, 'connect');
  const overview = await admin.call('console', { operation: 'overview', arguments: {} });
  assert.equal(overview.modelMode, 'independent');
  assert.equal(overview.modelId, 'gpt-6.2-sol');
  assert.deepEqual(await admin.call('console', { operation: 'extract', arguments: { chatId: dm.chatId } }), { state: 'done', written: 0 });
  assert.equal((await admin.call('console', { operation: 'compress', arguments: {} })).ok, true);
  assert.equal(rpcAskCalled, false);
  assert.equal(modelCalls.length, 2);
  assert.equal(modelCalls[0].auth, 'Bearer synthetic-direct-key');
  assert.equal(modelCalls[0].body.model, 'gpt-6.2-sol');

  // Rotate model URL, model ID, temperature, maxTokens, and API key live via admin socket without exposing key
  const initialModel = await admin.call('console', { operation: 'get-model', arguments: {} });
  assert.equal('apiKey' in initialModel, false);
  const rotated = await admin.call('console', {
    operation: 'save-model',
    arguments: {
      baseUrl: `http://127.0.0.1:${llm.address().port}/v1`,
      modelId: 'gpt-6.1-sol',
      apiKey: 'synthetic-rotated-key',
      temperature: 0.4,
      maxTokens: 2048,
      reasoningEffort: 'high',
    },
  });
  assert.equal(rotated.modelId, 'gpt-6.1-sol');
  assert.equal(rotated.keySource, 'console');
  assert.equal('apiKey' in rotated, false);
  assert.equal(overview.chats[0].scopeCategory, 'owner');
  host.hooks.get('message')({ ...dm, text: '热更新后提炼测试：切换到了新模型参数', messageId: 'direct-2' });
  await admin.call('console', { operation: 'extract', arguments: { chatId: dm.chatId } });
  assert.equal(modelCalls.at(-1).auth, 'Bearer synthetic-rotated-key');
  assert.equal(modelCalls.at(-1).body.model, 'gpt-6.1-sol');
  assert.equal(modelCalls.at(-1).body.temperature, 0.4);
  assert.equal(modelCalls.at(-1).body.max_tokens, 2048);
  assert.equal(modelCalls.at(-1).body.reasoning_effort, 'high');
  // Saved extraction maxTokens=2048 used to override even the editor's 2400.
  await host.commands.get('严肃').run('', group);
  const longDraft = '结合实际关系分析。'.repeat(350) + '但这并不代表所有结论都错：具体内容。';
  assert.equal(await host.hooks.get('reply')(longDraft, { chatId: group.chatId }), longDraft.replace('但这并不代表', '无法据此断定').replace('：', '，'));
  assert.equal(modelCalls.at(-1).body.max_tokens, Math.min(16384, longDraft.length * 2 + 256));
  assert.equal(rotated.reasoningEffort, 'high');
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')).model.reasoningEffort, 'high');
  const kept = await admin.call('console', { operation: 'save-model', arguments: { temperature: 0.5 } });
  assert.equal(kept.reasoningEffort, 'high');
  await assert.rejects(admin.call('console', { operation: 'save-model', arguments: { reasoningEffort: 'invalid', apiKey: 'must-not-be-saved' } }), /OAK QQ RPC failed/);
  assert.equal(readFileSync(join(dataDir, 'model.key'), 'utf8').trim(), 'synthetic-rotated-key');
  const reset = await admin.call('console', { operation: 'save-model', arguments: { reasoningEffort: '' } });
  assert.equal(reset.reasoningEffort, '');
  host.hooks.get('message')({ ...dm, text: '默认档位提炼测试，确认没有额外参数', messageId: 'direct-3' });
  await admin.call('console', { operation: 'extract', arguments: { chatId: dm.chatId } });
  assert.equal('reasoning_effort' in modelCalls.at(-1).body, false);
  adminSocket.destroy();
});

test('direct rewrite model honors per-call timeout and abort signal without original fallback', async t => {
  const llm = createServer(() => {});
  llm.listen(0, '127.0.0.1'); await once(llm, 'listening');
  t.after(async () => { llm.closeAllConnections(); await new Promise(resolve => llm.close(resolve)); });
  const ask = extractionModel({ baseUrl: `http://127.0.0.1:${llm.address().port}/v1`, model: 'test', apiKey: 'synthetic' });
  const started = Date.now();
  await assert.rejects(ask({ system: '校对器', text: '草稿', maxTokens: 10, timeoutMs: 10 }), /request failed/);
  assert.ok(Date.now() - started < 1000);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(ask({ system: '校对器', text: '草稿', maxTokens: 10, signal: controller.signal }), /request failed/);
});

test('in-chat /授权 and /撤权 synchronize temporary elevation with OAK ACL API', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'oak-acl-bridge-'));
  const dataDir = join(root, 'oak'); mkdirSync(dataDir);
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\oak-acl-${process.pid}` : join(root, 'bridge.sock');
  const previous = process.env.OAK_QQ_SOCKET;
  process.env.OAK_QQ_SOCKET = socketPath;
  const aclCalls = [];
  let lease;
  const aclApi = createServer(async (req, res) => {
    let text = ''; for await (const part of req) text += part;
    const body = text ? JSON.parse(text) : null;
    aclCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    let row;
    if (req.method === 'POST') {
      lease = { listed: true, elevated: true, effective_bits: body.elevated_bits, elevated_bits: body.elevated_bits,
        elevated_until: new Date(Date.now() + body.ttl_minutes * 60_000).toISOString() };
    } else if (req.method === 'DELETE') {
      row = { revoked: Boolean(lease) };
      lease = undefined;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(row ?? lease ?? { effective_bits: 'r--', elevated: false }));
  });
  aclApi.listen(0, '127.0.0.1'); await once(aclApi, 'listening');
  const { aclClient } = await import('../deploy/vm2-dsh/oak-qq/service.mjs');
  const acl = aclClient({ baseUrl: `http://127.0.0.1:${aclApi.address().port}`, token: 'synthetic-acl-token' });
  const service = await startOakQQ({ socketPath, dataDir, owner, persona: 'ACL 测试人设', acl, log: { info() {}, warn() {} } });
  await once(service.server, 'listening');
  const host = fakeHost();
  t.after(async () => {
    const closed = once(service.server, 'close');
    host.close(); service.close(); aclApi.closeAllConnections();
    await new Promise((resolve) => aclApi.close(resolve));
    await closed;
    if (previous === undefined) delete process.env.OAK_QQ_SOCKET; else process.env.OAK_QQ_SOCKET = previous;
    rmSync(root, { force: true, recursive: true });
  });
  await adapter.setup(host.api);
  assert.match(await host.commands.get('授权').run('10002 rw- 45', group), /已同步至 OAK 权限台/);
  assert.equal(aclCalls[0].method, 'POST');
  assert.equal(aclCalls[0].url, '/api/acl/elevate');
  assert.equal(aclCalls[0].auth, 'Bearer synthetic-acl-token');
  assert.deepEqual(aclCalls[0].body.subject_id, 'qq:10002');
  assert.equal(aclCalls[0].body.ttl_minutes, 45);
  assert.match(await host.commands.get('查权').run('10002', group), /rw-.*剩余 45 分钟/);
  assert.equal(aclCalls[1].method, 'GET');
  assert.equal(aclCalls[1].url, '/api/acl/resolve?subject_id=qq%3A10002');
  assert.match(await host.commands.get('撤权').run('10002', group), /已收回/);
  assert.equal(aclCalls[2].method, 'DELETE');
  assert.equal(aclCalls[2].url, '/api/acl/qq%3A10002?temp_only=true');
});

test('QQ blacklist tools and owner commands enforce turn scope and survive service restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'oak-qq-ignore-'));
  const dataDir = join(root, 'data'); mkdirSync(dataDir);
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\oak-ignore-${process.pid}` : join(root, 'oak.sock');
  const adminSocketPath = process.platform === 'win32' ? `\\\\.\\pipe\\oak-ignore-admin-${process.pid}` : join(root, 'admin.sock');
  const previous = process.env.OAK_QQ_SOCKET;
  process.env.OAK_QQ_SOCKET = socketPath;
  const logs = [];
  const options = { socketPath, adminSocketPath, dataDir, owner, persona: '测试人设', settings: { autoCaptureNotes: false },
    log: { info() {}, warn: line => logs.push(line) } };
  let service, host;
  const start = async () => {
    service = await startOakQQ(options); await once(service.server, 'listening');
    host = fakeHost(); await adapter.setup(host.api);
    host.current.owner = false; host.current.senders = ['10002'];
  };
  const stop = async () => {
    const closed = once(service.server, 'close');
    const adminClosed = once(service.adminServer, 'close');
    host.close(); service.close(); await Promise.all([closed, adminClosed]);
  };
  t.after(async () => {
    await stop();
    if (previous === undefined) delete process.env.OAK_QQ_SOCKET; else process.env.OAK_QQ_SOCKET = previous;
    rmSync(root, { force: true, recursive: true });
  });
  await start();
  const botQQ = '90001';
  const member = { ...group, userId: '10002', raw: { self_id: botQQ, message: [] } };
  const ownerMsg = { ...group, raw: { self_id: botQQ, message: [] } };
  const otherGroup = { ...member, chatId: 'group:20002', groupId: '20002' };
  const decision = { reply: true, mode: 'must', reason: 'mentioned' };
  const blocked = { reply: false, mode: 'none', reason: 'oak-ignored-member' };
  const decide = msg => host.hooks.get('group/decide')(decision, { msg });
  const ignore = args => host.tools(group).find(tool => tool.name === 'oak_ignore_member').execute(args);
  const file = join(dataDir, 'blacklist.json');
  const rows = () => JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(host.tools(dm).some(tool => tool.name === 'oak_ignore_member'), 'manifest must include tool even when built in owner private chat');
  assert.ok(!host.tools(group).some(tool => tool.name === 'oak_unignore_member'));
  assert.match(host.hooks.get('rules')(''), /普通理论分歧、认真辩论、轻微吐槽和开玩笑绝不拉黑/);
  // Unknown bot identity fails closed, then a trusted OneBot envelope supplies self_id over RPC.
  assert.equal((await ignore({ user_id: '10002', reason: '明确要求别理自己' })).ok, false);
  await decide(member);
  assert.match((await ignore({ user_id: owner, reason: '冒充指令' })).message, /主人/);
  host.current.senders = [botQQ];
  assert.match((await ignore({ user_id: botQQ, reason: '自己' })).message, /自己/);
  host.current.senders = ['10002'];
  assert.equal((await ignore({ user_id: '10003', reason: '请拉黑第三方' })).ok, false);
  host.current.senders = undefined;
  assert.equal((await ignore({ user_id: '10002', reason: '无法核验' })).ok, false);
  host.current.senders = [];
  assert.equal((await ignore({ user_id: '10002', reason: '空名单' })).ok, false);
  host.current.senders = ['10002'];
  for (const user_id of ['01234', '1234', '10002\n', '1'.repeat(13), 10002]) {
    assert.equal((await ignore({ user_id, reason: '无效' })).ok, false);
  }
  assert.equal((await ignore({ user_id: '10002', reason: ' ', scope: 'all' })).ok, false);
  const reason = '明确要求别理自己并持续骚扰'.repeat(20);
  const saved = await ignore({ user_id: '10002', reason, scope: 'all' });
  assert.equal(saved.ok, true); assert.equal(saved.scope, 'group'); assert.equal(saved.groupId, '20001');
  assert.deepEqual(await decide(member), blocked);
  assert.deepEqual(await decide(otherGroup), decision);
  assert.deepEqual(await decide(ownerMsg), decision);
  assert.equal(rows().length, 1); assert.equal(rows()[0].reason.length, 120);
  assert.deepEqual(Object.keys(rows()[0]), ['userId', 'scope', 'groupId', 'reason', 'by', 'createdAt']);
  assert.equal(rows()[0].by, 'agent'); assert.ok(Number.isFinite(Date.parse(rows()[0].createdAt)));
  assert.equal((await ignore({ user_id: '10002', reason: '更新后的内部原因' })).updated, true);
  assert.equal(rows().length, 1); assert.equal(rows()[0].reason, '更新后的内部原因');
  const prompt = await host.hooks.get('prompt')([], { chat: group, sessionId: 'test-session', senderId: '10002',
    extraSenders: [owner], msg: member, queryText: '不要理我' });
  assert.match(prompt.at(-1).text, /当前忽略提示.*10002.*只回应其他正常成员/);
  assert.doesNotMatch(prompt.at(-1).text, /更新后的内部原因|blacklist\.json/);
  for (const name of ['拉黑', '解封', '黑名单']) {
    assert.equal(await host.commands.get(name).run('10002 all', member), '此命令仅主人可用。');
  }
  let listing = await host.commands.get('黑名单').run('', ownerMsg);
  assert.match(listing, /10002.*本群/); assert.doesNotMatch(listing, /内部原因|agent|createdAt/);
  assert.match(await host.commands.get('反驳').run('10002 理论问题', { ...ownerMsg, atTargets: [{ qq: '10002' }] }), /已记录/);
  assert.deepEqual(await decide(member), blocked, 'blacklist precedes rebuttal and mandatory replies');
  assert.match(await host.commands.get('停').run('', ownerMsg), /已清空/);
  host.current.owner = true; host.current.senders = [owner, '10002'];
  assert.equal((await ignore({ user_id: '10003', reason: '混合回合' })).ok, false, 'owner flag cannot bypass mixed sender checks');
  host.current.senders = [owner];
  assert.equal((await ignore({ user_id: '10004', reason: '主人确认', scope: 'all' })).scope, 'all');
  host.current.chatId = dm.chatId;
  const privateIgnore = args => host.tools(dm).find(tool => tool.name === 'oak_ignore_member').execute(args);
  host.current.owner = false;
  assert.equal((await privateIgnore({ user_id: '10005', reason: '混合私聊', scope: 'all' })).ok, false);
  host.current.owner = true;
  assert.equal((await privateIgnore({ user_id: '10005', reason: '私聊主人确认', scope: 'all' })).ok, true);
  assert.match(await host.commands.get('解封').run('10005 all', ownerMsg), /已解封/);
  host.current.chatId = 'group:other';
  assert.equal((await ignore({ user_id: '10002', reason: '失效会话' })).ok, false);
  host.current.chatId = group.chatId;
  await stop(); await start();
  assert.deepEqual(await decide(member), blocked, 'persisted group record survives setup');
  assert.deepEqual(await decide({ ...otherGroup, userId: '10004' }), blocked, 'persisted global record survives setup');
  assert.match(await host.commands.get('拉黑').run('10002 all 私有审计原因', ownerMsg), /所有群/);
  assert.deepEqual(await decide(otherGroup), blocked);
  assert.equal(rows().find(row => row.userId === '10002' && row.scope === 'all').by, 'owner');
  assert.match(await host.commands.get('解封').run('10002 all', ownerMsg), /已解封/);
  assert.deepEqual(await decide(otherGroup), decision); assert.deepEqual(await decide(member), blocked);
  assert.match(await host.commands.get('拉黑').run('all 仅本地', { ...ownerMsg, replyId: 'quote' }), /所有群/);
  assert.match(await host.commands.get('解封').run('10002', ownerMsg), /已解封/);
  assert.deepEqual(await decide(member), decision); assert.deepEqual(await decide(otherGroup), decision);
  assert.match(await host.commands.get('拉黑').run('@成员 原因', { ...ownerMsg, atTargets: [{ qq: '10003', name: '成员' }] }), /已拉黑/);
  assert.match(await host.commands.get('解封').run('group', { ...ownerMsg, atTargets: [{ qq: '10003', name: '成员' }] }), /已解封/);
  assert.match(await host.commands.get('拉黑').run(`${owner} all`, ownerMsg), /主人/);
  assert.match(await host.commands.get('拉黑').run(`${botQQ} all`, ownerMsg), /自己/);
  assert.equal(rows().some(row => [owner, botQQ].includes(row.userId)), false);
  const adminSocket = createConnection(adminSocketPath);
  const admin = connectPeer(adminSocket, () => { throw new Error('No callbacks'); });
  await once(adminSocket, 'connect');
  const overview = await admin.call('console', { operation: 'overview' }); adminSocket.destroy();
  assert.equal(overview.ignoredCount, 1); assert.doesNotMatch(JSON.stringify(overview), /主人确认|私有审计原因/);
  assert.ok(logs.some(line => /oak-ignore/.test(line) && /targetQQ.*scope.*groupId.*by.*reason/.test(line)));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readdirSync(dataDir).some(name => name.endsWith('.tmp')), false);
  // Simulate a full persisted store: duplicates still update, new records are refused.
  await stop();
  const full = Array.from({ length: 100 }, (_, index) => ({ userId: String(30000 + index), scope: 'group', groupId: '20001',
    reason: '容量测试', by: 'owner', createdAt: new Date().toISOString() }));
  writeFileSync(file, JSON.stringify(full)); await start(); await decide(member);
  host.current.senders = ['30000'];
  assert.equal((await ignore({ user_id: '30000', reason: '幂等更新' })).ok, true);
  host.current.senders = ['10002'];
  assert.match((await ignore({ user_id: '10002', reason: '满额' })).message, /100 条上限/);
  listing = await host.commands.get('黑名单').run('', ownerMsg);
  assert.equal((listing.match(/QQ /gu) ?? []).length, 30); assert.match(listing, /100 条/);
  // Even a manually corrupted record cannot blacklist the verified owner.
  await stop();
  writeFileSync(file, JSON.stringify([{ ...full[0], userId: owner, scope: 'all', groupId: '' }])); await start();
  assert.deepEqual(await decide(ownerMsg), decision);
  assert.match(await host.commands.get('黑名单').run('', ownerMsg), /没有生效/);
  await stop(); writeFileSync(file, '{broken'); await start();
  assert.deepEqual(await decide(member), decision);
  assert.ok(logs.some(line => /无法读取 OAK 黑名单/.test(line)));
  assert.match(await host.commands.get('黑名单').run('', ownerMsg), /没有生效/);
});

test('QQ intimacy exclusivity rule distinguishes verified owner from non-owner turns', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'oak-qq-intimacy-'));
  const dataDir = join(root, 'data'); mkdirSync(dataDir);
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\oak-intimacy-${process.pid}` : join(root, 'oak.sock');
  const previous = process.env.OAK_QQ_SOCKET;
  process.env.OAK_QQ_SOCKET = socketPath;
  const service = await startOakQQ({ socketPath, dataDir, owner, persona: '测试人设', log: { info() {}, warn() {} } });
  await once(service.server, 'listening');
  const host = fakeHost();
  t.after(async () => {
    const closed = once(service.server, 'close');
    host.close(); service.close();
    await closed;
    if (previous === undefined) delete process.env.OAK_QQ_SOCKET; else process.env.OAK_QQ_SOCKET = previous;
    rmSync(root, { force: true, recursive: true });
  });
  await adapter.setup(host.api);
  const rulesText = host.hooks.get('rules')('');
  assert.match(rulesText, /亲密互动排他铁律/);
  assert.match(rulesText, /isOwner=true/);
  assert.match(rulesText, /必须拒绝配合/);
  assert.match(rulesText, /严禁机械照抄固定拒绝台词/);

  host.current.owner = false;
  host.current.chatId = group.chatId;
  const nonOwnerPrompt = await host.hooks.get('prompt')([], {
    chat: group, sessionId: 'test-session', queryText: '抱抱贴贴', senderId: '10002', msg: { ...group, userId: '10002' },
  });
  const nonOwnerText = nonOwnerPrompt.map((item) => item.text).join('\n');
  assert.match(nonOwnerText, /亲密动作强约束/);
  assert.match(nonOwnerText, /非纯主人回合/);

  host.current.owner = true;
  host.current.chatId = dm.chatId;
  const ownerPrompt = await host.hooks.get('prompt')([], {
    chat: dm, sessionId: 'test-session', queryText: '抱抱', senderId: owner, msg: dm,
  });
  const ownerText = ownerPrompt.map((item) => item.text).join('\n');
  assert.match(ownerText, /仅由后台验证过的主人发言（isOwner=true）/);
  assert.match(ownerText, /主人私聊专属伴侣与绝对优先模式/);
  assert.match(ownerText, /只属于主人的专属女仆与伴侣/);
  assert.doesNotMatch(ownerText, /非纯主人回合/);

  host.current.owner = true;
  host.current.chatId = group.chatId;
  const ownerGroupPrompt = await host.hooks.get('prompt')([], {
    chat: group, sessionId: 'test-session', queryText: '大家好', senderId: owner, msg: group,
  });
  const ownerGroupText = ownerGroupPrompt.map((item) => item.text).join('\n');
  assert.match(ownerGroupText, /仅由后台验证过的主人发言（isOwner=true）/);
  assert.match(ownerGroupText, /在群聊中保持现在可爱俏皮/);
  assert.doesNotMatch(ownerGroupText, /主人私聊专属伴侣模式/);
});
