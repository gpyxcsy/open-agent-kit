import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import { createGuard, denial, chinaDate, DEFENSIVE_PHRASES } from './oak-philosophy-bridge/policy.js';
import { apply, assemblePolicy } from './oak-philosophy-bridge/index.js';
const roots = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
function setup(config = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-tieba-test-')); roots.push(home);
  fs.mkdirSync(path.join(home, 'tieba-duty'));
  fs.writeFileSync(path.join(home, 'tieba-duty/config.json'), JSON.stringify({ bars: ['哲学'], replyPerDay: 10, ...config }));
  let clock = Date.parse('2026-12-13T15:59:00Z');
  const guard = createGuard({ home, allowSend: () => true, now: () => clock });
  return { ...guard, home, advance: ms => { clock += ms; } };
}
const exec = (tid = '123', name = 'tieba_reply', extra = {}) => ({ token: Symbol(), name,
  arguments: { tid, kw: '哲学', content: '这是纯文本哲学讨论。', confirm: true, ...extra } });
const ok = { isError: false, value: { ok: true, pid: '1' }, content: [] };
const fail = { isError: false, value: { ok: false, error: 'not sent' }, content: [] };
function send(g, e) { assert.equal(g.preflight(e), undefined); g.recordSuccess(e, ok); }

test('five OAK tools and Tieba read tools allowed, all other tools denied', () => {
  for (const n of ['ping', 'smart_rag_query', 'memory_recall', 'memory_remember', 'distill_and_promote'])
    assert.equal(denial('mcp__oak_philosophy__' + n, {}), undefined);
  assert.equal(denial('tieba_settings', {}), undefined);
  for (const n of ['bash', 'pwsh', 'read', 'write', 'web_search', 'web_fetch', 'run_code', 'mcp__oak_philosophy__runtime_switches'])
    assert.ok(denial(n, {}));
});
test('default denies all seven outbound tools', () => {
  for (const n of ['tieba_sign', 'tieba_follow', 'tieba_reply', 'tieba_reply_sub', 'tieba_reply_mention', 'tieba_new_thread', 'tieba_post_thread'])
    assert.match(denial(n, {}, false), /尚未授权/);
});
test('new thread tool requires allowNewThread and bar whitelist without consuming reply daily quota', () => {
  const g = setup({ bars: ['哲学', '大肥鱼'], allowNewThread: false });
  assert.match(g.preflight({ name: 'tieba_new_thread', arguments: { kw: '大肥鱼', title: '测试标题四个字', content: '这里是一段合规的测试正文。', confirm: true } }), /allowNewThread/);
  const g2 = setup({ bars: ['哲学', '大肥鱼'], allowNewThread: true });
  assert.match(g2.preflight({ name: 'tieba_new_thread', arguments: { kw: '其他吧', title: '测试标题四个字', content: '这里是一段合规的测试正文。', confirm: true } }), /白名单/);
  assert.equal(g2.preflight({ name: 'tieba_new_thread', arguments: { kw: '大肥鱼', title: '新来的鱼报到', content: '大家好，我是或许是鱼。\n\n平时住在独立记忆库里。', confirm: true } }), undefined);
});
test('all reply types vs separate follow-up per-floor budget', () => {
  const g = setup();
  for (let i = 0; i < 10; i++) send(g, exec(String(100 + i), 'tieba_reply'));
  assert.match(g.preflight(exec('999')), /每日主楼总回复.*10/);
  assert.equal(JSON.parse(fs.readFileSync(g.stateFile)).daily, 10);
  // Even when daily main-reply budget (10) is exhausted, per-floor sub-reply & mention follow-ups still have 3 independent slots per floor!
  for (let f = 0; f < 3; f++) send(g, exec('100', 'tieba_reply_sub', { pid: '555001', subId: String(900 + f), content: '这是该楼层的第' + f + '次追问。' }));
  assert.match(g.preflight(exec('100', 'tieba_reply_sub', { pid: '555001', subId: '999', content: '第四次应当拦截。' })), /此楼.*已回复 3 次/);
  // Another floor in the SAME thread still has its own independent 3 slots!
  send(g, exec('100', 'tieba_reply_sub', { pid: '555002', subId: '991', content: '另一层楼的第一条追问。' }));
  assert.equal(JSON.parse(fs.readFileSync(g.stateFile)).daily, 10);
});
test('mention reply resolves real tid and kw from tools/result and shares per-floor budget without consuming daily', () => {
  const g = setup();
  g.recordSuccess({ name: 'tieba_mentions' }, { isError: false, value: { ok: true, mentions: [{ pid: '88', quotePid: '777001', tid: '123', fname: '哲学' }] } });
  send(g, exec('123'));
  send(g, exec('123', 'tieba_reply_sub', { pid: '777001', subId: '1' }));
  send(g, { token: Symbol(), name: 'tieba_reply_mention', arguments: { postId: '88', content: '继续讨论这个论点。', confirm: true } });
  send(g, exec('123', 'tieba_reply_sub', { pid: '777001', subId: '2' }));
  // 4th follow-up on floor 123:777001 is blocked, while daily main replies is still 1 (not 4)!
  assert.match(g.preflight(exec('123', 'tieba_reply_sub', { pid: '777001', subId: '3' })), /此楼.*已回复 3 次/);
  assert.equal(JSON.parse(fs.readFileSync(g.stateFile)).daily, 1);
  assert.equal(JSON.parse(fs.readFileSync(g.stateFile)).floors['123:777001'], 3);
});
test('authenticated owner tieba mention bypasses bar whitelist and per-floor limit', () => {
  const g = setup();
  g.recordSuccess({ name: 'tieba_mentions' }, {
    isError: false,
    value: { ok: true, mentions: [{ pid: '901', quotePid: '777002', tid: '888', fname: '其他吧', isOwner: true }] },
  });
  for (let i = 0; i < 4; i++) {
    send(g, { token: Symbol(), name: 'tieba_reply_mention', arguments: { postId: '901', content: '收到，这个逻辑我马上按政治经济学给你拆一下。', confirm: true } });
  }
  assert.equal(JSON.parse(fs.readFileSync(g.stateFile)).daily, 0);
  // Owner @ thread also authorizes main-floor tieba_reply even outside bars whitelist
  send(g, { token: Symbol(), name: 'tieba_reply', arguments: { tid: '888', kw: '其他吧', content: '这是为主人在外吧补充的主楼长评。', confirm: true } });
  assert.equal(JSON.parse(fs.readFileSync(g.stateFile)).daily, 1);
  // Replies in a thread she already participated/posted in (state.json replied[tid]) allow follow-up even outside bars
  fs.writeFileSync(path.join(g.home, 'tieba-duty/state.json'), JSON.stringify({ replied: { '777': { kw: '大肥鱼' } } }));
  g.recordSuccess({ name: 'tieba_replyme' }, {
    isError: false,
    value: { ok: true, replies: [{ pid: '902', quotePid: '777003', tid: '777', fname: '大肥鱼', isOwner: false }] },
  });
  send(g, { token: Symbol(), name: 'tieba_reply_mention', arguments: { postId: '902', content: '谢谢鱼友捧场，有空常来楼里逛呀。', confirm: true } });
});
test('fourth reply to one thread rejected and limit persists over midnight', () => {
  const g = setup(); for (let i = 0; i < 3; i++) send(g, exec());
  assert.match(g.preflight(exec()), /同帖.*3/); g.advance(120000);
  assert.match(g.preflight(exec()), /同帖.*3/);
  send(g, exec('124')); assert.equal(JSON.parse(fs.readFileSync(g.stateFile)).daily, 1);
});
test('1800 main / 300 sub and mention character limits enforced', () => {
  const g = setup(); assert.equal(g.preflight(exec('1', 'tieba_reply', { content: ('字'.repeat(100) + '\n').repeat(17) + '字'.repeat(83) })), undefined);
  assert.match(g.preflight(exec('2', 'tieba_reply', { content: '字'.repeat(1801) })), /1800/);
  assert.match(g.preflight(exec('2', 'tieba_reply_sub', { pid: '991', content: '字'.repeat(301) })), /300/);
  const m = setup({ mentionEvery: true, mention: '吧友' });
  assert.match(m.preflight(exec('2', 'tieba_reply', { content: '字'.repeat(1798) })), /1800/);
});
test('Markdown, external links, internal IP, keys and pictures rejected', () => {
  for (const content of ['**加粗**', '# 标题', '> 引用', '[文字](网址)', '```code```', 'https://example.com', 'www.example.com',
    '内网 10.0.0.1', '地址 192.168.1.1', '地址 172.16.0.10', 'localhost', 'fd00::1', 'api_key=very-secret', 'BDUSS=secret-value',
    'sk-abcdefghijk1234', '-----BEGIN PRIVATE KEY-----', '真的吗✅']) {
    assert.ok(setup().preflight(exec('1', 'tieba_reply', { content })), content);
  }
  assert.match(setup().preflight(exec('1', 'tieba_reply', { imageId: 'abc' })), /纯文本/);
});
test('defensive phrases and customer-service tone rejected before reserving sends', () => {
  for (const phrase of [...DEFENSIVE_PHRASES, '首先谈概念，其次谈历史', '这 并不意\u200b味着']) {
    const g = setup();
    assert.match(g.preflight(exec('1', 'tieba_reply', { content: phrase + '，这里有一个论点。' })), /防御性套话或客服腔/);
    assert.equal(fs.existsSync(g.stateFile), false);
  }
  const g = setup();
  assert.equal(g.preflight(exec('2', 'tieba_reply', {
    content: '你的理解有一半是准确的：c/v 确实反映资本价值构成 [E1]。\n\nE1 —— 马克思《资本论》第一卷·第二十三章'
  })), undefined);
  assert.match(setup().preflight(exec('3', 'tieba_reply', {
    content: '特殊符号😀不允许'
  })), /特殊符号/);
  assert.match(setup().preflight(exec('4', 'tieba_reply', {
    content: '这次库里没翻到马恩列一手原文，只能按已有资料说到这。'
  })), /防御性套话/);
  assert.match(setup().preflight(exec('5', 'tieba_reply', {
    content: '恩格斯在《反杜林论》里早就讲透了，这件事没有这么简单。'
  })), /防御性套话/);
  assert.match(setup().preflight(exec('7', 'tieba_reply', {
    content: '这一点你说得对，我前面的观点应当收回。'
  })), /防御性套话/);
  assert.match(setup().preflight(exec('8', 'tieba_reply', {
    content: '你心里拧巴，不是因为爱看几个好看角色不够坚定，而是因为被强塞了清教徒式的道德审判。'
  })), /先否定再转折/);
  assert.match(setup().preflight(exec('9', 'tieba_reply', {
    content: '平时买张月卡很正常。\n不过要紧的不是戒断娱乐，而是搞清楚钱花哪了。\n另外这事其实不是消费问题，而是分配问题。'
  })), /先否定再转折/);
  assert.match(setup().preflight(exec('10', 'tieba_reply', {
    content: '这是超过两百二十个字却完全没有换行的长段落文本。'.repeat(12)
  })), /多换行分段/);
  assert.match(setup().preflight(exec('11', 'tieba_reply', {
    content: '按照经典论断，“一切已往的道德论归根到底都是当时的社会经济状况的产物”（《马克思恩格斯选集》第3卷）。'
  })), /禁止使用“……”（《》）/);
  assert.match(setup().preflight(exec('12', 'tieba_reply_sub', {
    pid: '991', content: '这里，“消费资料的任何一种分配”（《马克思恩格斯全集》第19卷）已经说得很清楚。'
  })), /禁止使用“……”（《》）/);
  assert.match(setup().preflight(exec('13', 'tieba_reply', {
    content: '这个论证有原著支撑[E1]。\n\n这里故意忘写末尾出处。'
  })), /补齐对应的/);
});
test('persona hot reloads on every assembly while fixed tool policy remains', () => {
  const g = setup(); const file = path.join(g.home, 'persona.md');
  fs.writeFileSync(file, '新的贴吧人设甲：直接回应具体论点。');
  const first = assemblePolicy(file);
  fs.writeFileSync(file + '.tmp', '新的贴吧人设乙：先判断，再给原文。');
  fs.renameSync(file + '.tmp', file);
  const second = assemblePolicy(file);
  assert.match(first, /人设甲/); assert.match(second, /人设乙/); assert.doesNotMatch(second, /人设甲/);
  for (const text of [first, second, assemblePolicy(path.join(g.home, 'missing.md'))]) {
    assert.match(text, /smart_rag_query/); assert.match(text, /tieba_forum/);
    assert.match(text, /最多1800字/); assert.match(text, /OAK_TIEBA_ALLOW_SEND=1/);
  }
  fs.writeFileSync(file, ''); assert.match(assemblePolicy(file), /严肃的政治经济学/);
});
test('bar whitelist empty, unknown bar, missing thread and unknown mention fail closed', () => {
  assert.match(setup({ bars: [] }).preflight(exec()), /白名单.*为空/);
  assert.match(setup().preflight(exec('1', 'tieba_reply', { kw: '其他' })), /白名单/);
  assert.match(setup().preflight(exec('')), /tid/);
  assert.match(setup().preflight({ name: 'tieba_reply_mention', arguments: { postId: '88', content: '正常内容' } }), /无法确认/);
});
test('parallel/cross-process preflight reservations prevent eleventh send', () => {
  const g = setup(); for (let i = 0; i < 10; i++) assert.equal(g.preflight(exec(String(i))), undefined);
  const second = createGuard({ home: g.home, allowSend: () => true, now: () => Date.parse('2026-12-13T15:59:00Z') });
  assert.match(second.preflight(exec('999')), /每日主楼总回复/);
});
test('explicit send failure releases reservation, unknown outcome retains it, success records once', () => {
  const g = setup(); const e = exec(); assert.equal(g.preflight(e), undefined); g.recordSuccess(e, fail);
  assert.equal(JSON.parse(fs.readFileSync(g.stateFile)).daily, 0);
  const e2 = exec(); assert.equal(g.preflight(e2), undefined); g.recordSuccess(e2, { isError: true });
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(g.stateFile)).pending).length, 1);
  g.recordSuccess(e2, ok); g.recordSuccess(e2, ok);
  assert.equal(JSON.parse(fs.readFileSync(g.stateFile)).daily, 1);
});
test('legacy JSON text result wrapper counted correctly', () => {
  const g = setup(); const e = exec(); g.preflight(e);
  g.recordSuccess(e, { isError: false, value: { content: [{ type: 'text', text: '{"ok":true,"pid":"1"}' }] } });
  assert.equal(JSON.parse(fs.readFileSync(g.stateFile)).daily, 1);
});
test('configured lower daily limit and corrupt state fail closed', () => {
  const g = setup({ replyPerDay: 1 }); send(g, exec()); assert.match(g.preflight(exec('2')), /每日主楼总回复.*1/);
  fs.writeFileSync(g.stateFile, '{broken'); assert.match(g.preflight(exec('3')), /状态损坏/);
});
test('customizable guard-policy.json overrides thread limit, follow-up floor limit, daily limit, allowSend and punctuation rule', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-tieba-custom-')); roots.push(home);
  fs.mkdirSync(path.join(home, 'tieba-duty'));
  fs.writeFileSync(path.join(home, 'tieba-duty/config.json'), JSON.stringify({ bars: ['哲学'], replyPerDay: 10 }));
  const gp = path.join(home, 'guard-policy.json');
  fs.writeFileSync(gp, JSON.stringify({ allowSend: true, dailyReplyLimit: 15, threadReplyLimit: 5, followUpPerFloorLimit: 4, strictPunctuation: false }));
  const g = createGuard({ home, policyFile: gp });
  for (let i = 0; i < 5; i++) send(g, { token: Symbol(), name: 'tieba_reply', arguments: { tid: '777', kw: '哲学', content: `讨论第${i}点：允许自定义标点！`, confirm: true } });
  assert.match(g.preflight(exec('777')), /同帖已回复 5 次/);
  // Custom followUpPerFloorLimit = 4
  for (let i = 0; i < 4; i++) send(g, exec('777', 'tieba_reply_sub', { pid: '888', subId: String(i), content: `第${i}次楼层追问：` }));
  assert.match(g.preflight(exec('777', 'tieba_reply_sub', { pid: '888', subId: '99' })), /此楼.*已回复 4 次/);
  // Test threadReplyLimit = 0 and followUpPerFloorLimit = 0 mean unlimited
  fs.writeFileSync(gp, JSON.stringify({ allowSend: true, dailyReplyLimit: 15, threadReplyLimit: 0, followUpPerFloorLimit: 0, strictPunctuation: true }));
  send(g, exec('777'));
  send(g, exec('777', 'tieba_reply_sub', { pid: '888', subId: '100' }));
  assert.match(g.preflight(exec('777', 'tieba_reply', { content: '特殊符号😀拦截' })), /特殊符号/);
});
test('invalid thread counters and stale lock fail closed', () => {
  const g = setup(); send(g, exec());
  const state = JSON.parse(fs.readFileSync(g.stateFile)); state.threads['123'] = 'invalid';
  fs.writeFileSync(g.stateFile, JSON.stringify(state));
  assert.match(g.preflight(exec()), /结构无效/);
  const other = setup(); fs.writeFileSync(other.stateFile + '.lock', '');
  assert.match(other.preflight(exec()), /锁定/);
});
test('China date resets at UTC 16:00', () => {
  assert.equal(chinaDate(Date.parse('2026-12-13T15:59:59Z')), '2026-12-13');
  assert.equal(chinaDate(Date.parse('2026-12-13T16:00:00Z')), '2026-12-14');
});
test('plugin registers tools/result and independent non-interpolated prompt section', () => {
  let listener, section, gate;
  apply({ effect: fn => fn(), systemPrompt: { section: s => { section = s; } },
    tools: { guard: fn => { gate = fn; } }, on: (event, fn) => { assert.equal(event, 'tools/result'); listener = fn; } });
  assert.equal(section.interpolate, false); assert.equal(typeof listener, 'function');
  assert.equal(typeof section.text, 'function');
  assert.match(section.text(), /严肃的政治经济学/);
  assert.match(section.text(), /固定执行规则/);
  assert.match(gate({ name: 'bash', arguments: {} }), /禁止系统/);
});
