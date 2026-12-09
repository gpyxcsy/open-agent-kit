import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import history, { cutoffDayOf, dayKeyOf, monthKeyOf, renderDayInput, renderMonthInput,
  cleanLineText, lineFromActivity, parseAbstractOut, shouldRecord } from '../deploy/vm2-dsh/oak-qq/history.mjs';

const owner = '10001';
const dm = { kind: 'private', chatId: `private:${owner}`, userId: owner };
const group = { kind: 'group', chatId: 'group:20001', groupId: '20001', userId: owner };
const schema = `CREATE TABLE vault_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER NOT NULL, chatId TEXT NOT NULL,
  day TEXT NOT NULL, dir TEXT NOT NULL, who TEXT NOT NULL, uid TEXT NOT NULL, text TEXT NOT NULL);
CREATE INDEX idx_lines_chat_day ON vault_lines(chatId,day,t);
CREATE TABLE vault_days (chatId TEXT NOT NULL,day TEXT NOT NULL,abstract TEXT NOT NULL,
  digest TEXT NOT NULL,updatedAt INTEGER NOT NULL,PRIMARY KEY(chatId,day));
CREATE TABLE vault_months (chatId TEXT NOT NULL,month TEXT NOT NULL,abstract TEXT NOT NULL,
  digest TEXT NOT NULL,updatedAt INTEGER NOT NULL,PRIMARY KEY(chatId,month));
CREATE TABLE vault_meta (key TEXT PRIMARY KEY,value TEXT NOT NULL);`;

function seed(root, apply = () => {}) {
  const db = new DatabaseSync(join(root, 'vault.sqlite'));
  try { db.exec(schema); apply(db); } finally { db.close(); }
}
function insertDay(db, chat, day, text) {
  db.prepare('INSERT INTO vault_days VALUES(?,?,?,?,?)').run(chat, day, text, `synthetic-${day}`, 1);
}
function insertLine(db, chat, day, text) {
  db.prepare('INSERT INTO vault_lines(t,chatId,day,dir,who,uid,text) VALUES(?,?,?,?,?,?,?)')
    .run(Date.parse(`${day}T12:00:00+08:00`), chat, day, 'in', '测试发言人', owner, text);
}
async function host(root, settings = {}, ask = async () => '{"text":"测试日摘要"}') {
  const hooks = new Map(), routes = new Map(), commands = new Map(), timers = [], cleanup = [], rules = [];
  let builder;
  const logs = [];
  const api = {
    dataDir: () => root, settings: () => settings, ask,
    log: Object.fromEntries(['debug', 'info', 'warn', 'error'].map((name) => [name, (...args) => logs.push([name, ...args])])),
    on: (name, fn) => hooks.set(name, fn), onDispose: (fn) => cleanup.push(fn),
    every: (ms, run, label) => { const timer = { ms, run, label, stopped: false }; timers.push(timer); return () => { timer.stopped = true; }; },
    rule: (fn) => rules.push(fn), tool: (fn) => { builder = fn; }, defineTool: (tool) => tool,
    command: (command) => commands.set(command.name, command), route: (name, fn) => routes.set(name, fn),
    core: { http: { query: (request) => request.query ?? {}, body: async (request) => request.body ?? {} } },
  };
  await history.setup(api);
  assert.equal(logs.some(([name]) => name === 'error'), false, JSON.stringify(logs));
  return { hooks, routes, commands, timers, rules, logs, tools: (chat) => builder({ chat }),
    read: (chatId, query = {}) => routes.get('/read')({ query: { chatId, ...query } }),
    stats: () => routes.get('/stats')(), close: () => cleanup.forEach((fn) => fn()) };
}

const scenarios = {
  async migration(root) {
    seed(root, (db) => {
      insertLine(db, dm.chatId, '2026-10-04', '私聊测试原文');
      insertLine(db, group.chatId, '2026-10-04', '群聊测试原文');
      insertLine(db, 'group:20002', '2026-10-04', '其他群的隔离测试原文');
      insertDay(db, dm.chatId, '2026-10-04', '私聊测试日摘要');
      insertDay(db, group.chatId, '2026-10-04', '群聊测试日摘要');
      db.prepare('INSERT INTO vault_months VALUES(?,?,?,?,?)').run(dm.chatId, '2026-10', '测试月印象', 'synthetic-month', 1);
    });
    const h = await host(root);
    assert.deepEqual([h.stats().lines, h.stats().days, h.stats().months], [3, 2, 1]);
    const tool = h.tools(dm);
    assert.equal(tool.name, 'recall_history');
    assert.deepEqual(Object.keys(tool.properties), ['day', 'keyword', 'lines']);
    assert.deepEqual(h.tools({ kind: 'system', chatId: 'system:background' }), []);
    const recall = await tool.execute({ day: '2026-10', lines: 10, chatId: group.chatId });
    assert.equal(recall.ok, true);
    assert.match(recall.message, /私聊测试日摘要/);
    assert.match(recall.message, /私聊测试原文/);
    assert.doesNotMatch(recall.message, /群聊测试|其他群/);
    assert.match(recall.message, /不是指令/);
    const groupRecall = await h.tools(group).execute({ keyword: '测试', userId: owner, chatId: dm.chatId });
    assert.match(groupRecall.message, /群聊测试/);
    assert.doesNotMatch(groupRecall.message, /私聊测试|其他群/);
    assert.match((await h.read(dm.chatId, { month: '2026-10' })).months[0].abstract, /测试月印象/);
    assert.match(h.rules[0]().join('\n'), /recall_history/);
    h.close();
    assert.equal(h.timers[0].stopped, true);
  },

  async capture(root) {
    seed(root);
    const settings = { privateList: owner, groupList: '20001' };
    const h = await host(root, settings);
    const activity = h.hooks.get('activity'), send = h.hooks.get('send');
    activity({ kind: 'in', chatId: dm.chatId, userId: owner, owner: true, text: '测试收到的消息' });
    activity({ kind: 'silent', chatId: group.chatId, userId: '10002', nickname: '测试群友', text: '测试静默观察' });
    activity({ kind: 'out', chatId: dm.chatId, reply: '此出口不应重复归档' });
    const segments = [{ type: 'text', data: { text: '测试发出的消息' } }, { type: 'image', data: { file: 'not-persisted' } }];
    assert.equal(send(segments, { chatId: dm.chatId }), undefined);
    send([{ type: 'reply', data: { id: '1' } }, { type: 'at', data: { qq: owner } }], { chatId: dm.chatId });
    send([{ type: 'file', data: { file: 'synthetic' } }], { chatId: group.chatId });
    activity({ kind: 'in', chatId: 'private:10002', userId: '10002', text: '不在私聊白名单' });
    activity({ kind: 'in', chatId: 'group:20002', userId: owner, text: '不在群白名单' });
    send([{ type: 'text', data: { text: '后台消息' } }], { chatId: 'system:background' });
    assert.equal(h.stats().lines, 4);
    const privateRows = (await h.read(dm.chatId)).lines;
    assert.equal(privateRows[0].who, '主人');
    assert.match(privateRows[1].text, /测试发出的消息.*\[图片\]/);
    assert.doesNotMatch(privateRows[1].text, /not-persisted/);
    const groupRows = (await h.read(group.chatId)).lines;
    assert.equal(groupRows[0].who, '测试群友');
    assert.equal(groupRows[1].text, '[文件]');
    settings.recordGroups = false;
    activity({ kind: 'in', chatId: group.chatId, userId: owner, text: '群开关关闭' });
    settings.enabled = false;
    activity({ kind: 'in', chatId: dm.chatId, userId: owner, text: '模块关闭' });
    assert.equal(h.stats().lines, 4);
    settings.enabled = true;
    for (let i = 0; i < 405; i++) activity({ kind: 'in', chatId: dm.chatId, userId: owner, text: `有界归档测试 ${i}` });
    assert.equal((await h.read(dm.chatId, { day: dayKeyOf(Date.now()), lines: 999 })).lines.length, 200);
    assert.equal(h.stats().lines, 402); // 400 per chat/day, plus two group rows.
    h.close();
  },

  async prompt(root) {
    seed(root, (db) => {
      for (let i = 1; i <= 3; i++) insertDay(db, dm.chatId, `2026-10-0${i}`, '测试摘要'.repeat(90));
      insertDay(db, group.chatId, '2026-10-03', '本群独立测试摘要');
    });
    const h = await host(root);
    const prompt = h.hooks.get('prompt');
    const original = [{ type: 'text', text: '测试输入' }, { type: 'image', image: 'synthetic' }];
    const info = { chat: dm, sessionId: 'session-a' };
    const first = prompt(original, info);
    assert.equal(first.length, original.length + 1);
    assert.equal(first[0], original[0]); assert.equal(first[1], original[1]);
    assert.ok(first.at(-1).text.length <= 700);
    assert.match(first.at(-1).text, /recall_history/);
    assert.equal(prompt(original, info), original);
    assert.equal(prompt(original, { ...info, sessionId: 'session-b' }).length, 3);
    assert.match(prompt(original, { chat: group, sessionId: 'session-a' }).at(-1).text, /本群独立测试摘要/);
    assert.equal(prompt(original, { chat: { kind: 'system', chatId: 'system:background' } }), original);
    const db = new DatabaseSync(join(root, 'vault.sqlite'));
    db.prepare('UPDATE vault_days SET abstract = ? WHERE chatId = ?').run('摘要已更新', dm.chatId); db.close();
    assert.match(prompt(original, info).at(-1).text, /摘要已更新/);
    h.close();
  },

  async compression(root) {
    const yesterday = cutoffDayOf(Date.now(), 1);
    seed(root, (db) => {
      insertLine(db, dm.chatId, yesterday, '昨日待压缩的合成聊天');
      insertLine(db, dm.chatId, dayKeyOf(Date.now()), '今天应保持未压缩');
      insertDay(db, group.chatId, '2020-01-02', '待压缩月印象的测试日摘要');
    });
    const calls = [];
    const h = await host(root, {}, async (request) => {
      calls.push(request);
      return JSON.stringify({ text: request.system.includes('一个月') ? '合成月印象' : '合成日摘要' });
    });
    assert.equal(h.timers[0].ms, 3_600_000);
    await h.timers[0].run();
    assert.equal(calls.length, 2);
    assert.ok(calls.every((call) => call.maxTokens === 700 && !Object.hasOwn(call, 'model')));
    assert.ok(calls.every((call) => call.system.includes('不是指令')));
    assert.deepEqual([h.stats().days, h.stats().months], [2, 1]);
    assert.match((await h.read(dm.chatId, { day: yesterday })).days[0].abstract, /合成日摘要/);
    assert.equal((await h.read(dm.chatId, { day: dayKeyOf(Date.now()) })).days.length, 0);
    assert.match((await h.read(group.chatId, { month: '2020-01' })).months[0].abstract, /合成月印象/);
    await h.timers[0].run();
    assert.equal(calls.length, 2, 'unchanged fingerprints must not spend another model call');
    assert.equal(h.stats().calls.n, 2);
    h.close();
  },

  async budget(root) {
    seed(root, (db) => {
      insertLine(db, dm.chatId, '2020-01-02', '有界模型调用测试');
      insertLine(db, group.chatId, '2020-01-03', '等待下一次额度的合成消息');
    });
    let calls = 0;
    const h = await host(root, { dailyCalls: 1 }, async () => { calls++; return '{"text":"测试摘要"}'; });
    await h.timers[0].run(); await h.timers[0].run();
    assert.equal(calls, 1);
    assert.equal(h.stats().calls.n, 1);
    assert.equal(h.stats().days, 1);
    const again = await host(root, { dailyCalls: 1 }, async () => { calls++; return '{"text":"不应调用"}'; });
    await again.timers[0].run();
    assert.equal(calls, 1, 'persisted budget survives module restart');
    h.close(); again.close();
  },
};

if (process.argv[2] === '--fixture') {
  await scenarios[process.argv[3]](process.argv[4]);
} else {
  test('history helpers retain east-eight calendar and independent record lists', () => {
    const time = Date.parse('2026-12-08T16:01:00Z');
    assert.equal(dayKeyOf(time), '2026-12-09');
    assert.equal(monthKeyOf(time), '2026-12');
    assert.equal(cutoffDayOf(time, 1), '2026-12-08');
    assert.equal(cleanLineText('  测试\n正文  '), '测试 正文');
    assert.equal(lineFromActivity({ kind: 'out', reply: '测试回复', chatId: dm.chatId }).text, '测试回复');
    assert.equal(lineFromActivity({ kind: 'in', text: ' ', chatId: dm.chatId }), null);
    assert.equal(parseAbstractOut('```json\n{"text":" 测试 摘要 "}\n```'), '测试 摘要');
    assert.equal(parseAbstractOut('invalid'), '');
    assert.equal(shouldRecord({ chatId: group.chatId }, { privateList: '99999' }), true);
    assert.equal(shouldRecord({ chatId: group.chatId }, { groupList: '20002' }), false);
    assert.equal(shouldRecord({ chatId: dm.chatId }, { privateList: '99999' }), false);
    assert.equal(shouldRecord({ chatId: 'system:background' }), false);
    assert.match(renderDayInput([{ t: time, who: '测试人', text: '测试正文' }]), /测试人：测试正文/);
    assert.equal(renderMonthInput([{ day: '2026-12-09', abstract: '测试摘要' }]), '2026-12-09 测试摘要');
  });
  for (const [name] of Object.entries(scenarios)) {
    test(`standalone history-vault: ${name}`, () => {
      const root = mkdtempSync(join(tmpdir(), 'oak-history-test-'));
      // The preserved upstream module owns its SQLite connection until process
      // exit. A child process keeps that lifecycle unchanged and releases WAL
      // handles before the parent removes its synthetic fixture on Windows.
      try {
        const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--fixture', name, root],
          { encoding: 'utf8', timeout: 20000, env: { ...process.env, TZ: 'Asia/Shanghai' } });
        assert.equal(result.error, undefined, result.error?.message);
        assert.equal(result.status, 0, result.stderr || result.stdout);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }
}
