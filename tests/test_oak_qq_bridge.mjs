import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { connectPeer } from '../deploy/vm2-dsh/aurabot-modules/oak-philosophy/rpc.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import adapter from '../deploy/vm2-dsh/aurabot-modules/oak-philosophy/index.mjs';
import { startOakQQ } from '../deploy/vm2-dsh/oak-qq/service.mjs';

const owner = '10001';
const dm = { kind: 'private', chatId: `private:${owner}`, userId: owner };
const group = { kind: 'group', chatId: 'group:20001', groupId: '20001', userId: owner };

function fakeHost() {
  const hooks = new Map(), commands = new Map(), listeners = new Map();
  const cleanup = [];
  let factory;
  const current = { owner: true, chatId: group.chatId };
  const api = {
    core: { identity: { owner: () => owner }, hub: { chatOfSession: () => current.chatId, turnSendersAllOwner: () => current.owner } },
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

test('QQ adapter preserves behavior over a separate OAK process boundary without local data or credentials', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'oak-bridge-'));
  const dataDir = join(root, 'oak'); mkdirSync(dataDir);
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\oak-test-${process.pid}` : join(root, 'bridge.sock');
  const adminSocketPath = process.platform === 'win32' ? `\\\\.\\pipe\\oak-admin-test-${process.pid}` : join(root, 'admin.sock');
  const previous = process.env.OAK_QQ_SOCKET;
  process.env.OAK_QQ_SOCKET = socketPath;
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
  assert.match(host.hooks.get('persona')('upstream'), /独立 OAK 人设/);
  assert.doesNotMatch(host.hooks.get('persona')('upstream'), /upstream/);
  assert.match(await host.commands.get('严肃').run('', group), /严肃/);
  assert.match(await host.commands.get('反驳').run('引用论点', { ...group, replyId: '1' }), /已记录/);
  assert.match(await host.commands.get('模式').run('', group), /serious.*1 项/);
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
  adminSocket.destroy();
  assert.ok(readdirSync(dataDir).includes('state.json'));
  assert.ok(readdirSync(dataDir).includes('extract_queue.sqlite'));
});
