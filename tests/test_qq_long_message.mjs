import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { spawnSync } from 'node:child_process';
import { QQ_TEXT_CHARS, splitLongText, splitLongItems } from '../deploy/vm2-dsh/aurabot-modules/oak-philosophy/long-message.mjs';
import { seriousFormatHits, rewriteReply } from '../deploy/vm2-dsh/oak-qq/engine.mjs';

const prose = n => Array.from({ length: n }, (_, i) => String.fromCodePoint(0x4e00 + i % 1000)).join('');
const wellFormed = text => assert.equal(text.isWellFormed(), true);

test('short messages and already parsed daily bubbles are identity-preserving', () => {
  for (const value of ['好呀！', '好呀！|||你继续～', '字'.repeat(QQ_TEXT_CHARS)]) assert.deepEqual(splitLongText(value), [value]);
  const items = [{ kind: 'text', value: '好呀！', replyTo: '456' }, { kind: 'text', value: '你继续～' }, { kind: 'sticker', value: {} }];
  assert.equal(splitLongItems(items), items);
});

for (const length of [2500, 4500, 8000]) test(`${length}-character serious prose splits losslessly with citations controls and source rows`, () => {
  const body = prose(length).match(/.{1,180}/gu).join('，').match(/.{1,550}/gu).join('。\n\n');
  const sources = '\n\nE1 —— 作者甲，《书名甲》，第12-13页。\nE2 —— 作者乙，《书名乙》，第45页。';
  const text = `<reply:456><at:123>${body}[E1]。另一论据[E2]。${sources}`;
  assert.deepEqual(seriousFormatHits(text), []);
  const parts = splitLongText(text);
  assert.ok(parts.length > 1);
  assert.equal(parts.join(''), text);
  for (const part of parts) {
    assert.ok(part.length <= QQ_TEXT_CHARS); wellFormed(part);
    assert.doesNotMatch(part.replace(/<(?:at|reply):\d+>/gu, ''), /\|\|\||[:：；;！？!?]/u);
  }
  assert.ok(parts[0].startsWith('<reply:456><at:123>'));
  assert.ok(parts.slice(1).every(part => !/<(?:at|reply):/u.test(part)));
  for (const row of sources.trim().split('\n')) assert.equal(parts.filter(part => part.includes(row)).length, 1);
  assert.deepEqual(seriousFormatHits(parts.join('')), []);
  const items = splitLongItems([{ kind: 'text', value: text, replyTo: '456' }]);
  assert.equal(items[0].replyTo, '456');
  assert.ok(items.slice(1).every(item => !('replyTo' in item)));
});

test('1300-character theory splits into three lossless parts and short daily bubbles stay intact', () => {
  const citation = 'E1 —— 马克思，《资本论》，第54页。';
  const text = '理论分析，'.repeat(255) + citation;
  const parts = splitLongText(text);
  assert.equal(parts.length, 3);
  assert.ok(parts.every(part => part.length <= 500));
  assert.equal(parts.join(''), text);
  assert.equal(parts.filter(part => part.includes(citation)).length, 1);
  const daily = '日常消息'.repeat(10);
  assert.deepEqual(splitLongText(daily), [daily]);
});

test('continuous prose and emoji hard-cuts preserve safe codepoints and reference atoms', () => {
  for (const text of [prose(8000), '𠮷😀'.repeat(2500), '文'.repeat(1198) + '[E1]' + '字'.repeat(1300), '文'.repeat(1198) + '<at:123><reply:456>' + '字'.repeat(1300)]) {
    const parts = splitLongText(text);
    assert.equal(parts.join(''), text);
    for (const part of parts) { assert.ok(part.length <= QQ_TEXT_CHARS); wellFormed(part); }
    for (const atom of text.match(/<(?:at|reply):\d+>|\[E\d+\]/gu) ?? []) assert.ok(parts.some(part => part.includes(atom)));
  }
});

test('natural boundary precedence and oversized atomic citations have explicit bounds', () => {
  for (const sep of ['\n\n', '\n', '。', '，', '、']) {
    const text = '甲'.repeat(300) + sep + '乙'.repeat(300);
    assert.equal(splitLongText(text)[0], '甲'.repeat(300) + sep);
  }
  assert.doesNotThrow(() => splitLongText('正文\nE1 —— ' + '出'.repeat(700)));
  assert.throws(() => splitLongText('正文\nE1 —— ' + '出'.repeat(1300)), /host/);
  assert.throws(() => splitLongText('正文', 0), /limit/);
});

test('long rewrite budgets grow but remain bounded and truncated rewrites still fail closed', async () => {
  for (const length of [40, 2500, 4500, 8000, 32000]) {
    const original = prose(length) + '但这并不代表所有结论都错：内容。';
    const expected = original.replace('但这并不代表', '无法据此断定').replace('：', '，');
    const result = await rewriteReply({ text: original, serious: true, ask: async options => {
      assert.equal(options.maxTokens, Math.min(16384, Math.max(2400, Array.from(original).length * 2 + 256)));
      return expected;
    } });
    // Existing 32000-unit maximum still applies to corrected output.
    assert.equal(result.status, length === 32000 ? 'blocked' : 'rewritten');
  }
  const original = prose(4500) + '但这并不代表所有结论都错：内容。';
  const result = await rewriteReply({ text: original, serious: true, ask: async () => original.slice(0, 800) });
  assert.equal(result.status, 'blocked');
  assert.ok(result.reasons.includes('原稿有效内容保留不足或新增内容过多'));
});

// Run with a read-only copy of the inspected upstream files. No installed
// Aurabot, model, network, or QQ endpoint is executed by this regression test.
const sourceRoot = process.env.AURABOT_SOURCE_ROOT;
test('VM135 actual guard and delivery-loop contract: bounded long prose reaches paced items without truncation', { skip: !sourceRoot }, async () => {
  const guardSource = readFileSync(join(sourceRoot, 'guard.js'), 'utf8');
  const patcher = spawnSync(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), ['-c', 'import sys; from scripts.aurabot_long_message_patch import transform; sys.stdout.buffer.write(transform(sys.stdin.buffer.read()))'], { input: guardSource, encoding: 'utf8' });
  assert.equal(patcher.status, 0, patcher.stderr);
  const before = await import('data:text/javascript;base64,' + Buffer.from(guardSource).toString('base64'));
  const after = await import('data:text/javascript;base64,' + Buffer.from(patcher.stdout).toString('base64'));
  assert.equal(before.guardOutgoing(prose(2500)).reason, 'too-long');
  for (const size of [2500, 4500, 8000]) assert.equal(after.guardOutgoing(prose(size)).ok, true);
  assert.equal(after.guardOutgoing('字'.repeat(32001)).reason, 'too-long');
  for (const value of ['做。'.repeat(1300), '草稿：\n' + prose(2500)]) assert.equal(after.guardOutgoing(value).ok, false);
  const reply = readFileSync(join(sourceRoot, 'reply.js'), 'utf8');
  const hub = readFileSync(join(sourceRoot, 'hub.js'), 'utf8');
  for (const [name, expected] of Object.entries({
    'guard.js': '1677db530f87036af47a8b796cd782ff881d6f0efb86fa1fec77a0bf9d20180f',
    'reply.js': 'e670a0a09dac69d630d8a8aada29ea08a5bf7a68c4f097ea3ece5421abcbbc8e',
    'hub.js': '35e22522c8335a4aacb9ae84307783b11baffa31d57c54aeacc125247f8da17c',
  })) assert.equal(createHash('sha256').update(readFileSync(join(sourceRoot, name))).digest('hex'), expected);
  const { parseReply, cleanOutboundText, cleanOutboundSegments, tidyPunctuation } = await import(pathToFileURL(join(sourceRoot, 'src/chat/reply.js')).href);
  const daily = parseReply('<reply:456>好呀！|||你继续～').items;
  assert.equal(splitLongItems(daily), daily);
  const marked = '<reply:456><at:123>' + prose(2500) + '😀𠮷[E1]。\nE1 —— 作者，《书名》，第12页。';
  const parsed = parseReply(marked).items;
  const segmented = splitLongItems(parsed);
  assert.equal(segmented[0].replyTo, '456');
  assert.ok(segmented.slice(1).every(item => !item.replyTo && !item.value.includes('<at:123>')));
  assert.equal(segmented.map(item => item.value).join(''), parsed.map(item => item.value).join(''));
  for (const item of segmented) {
    assert.equal(cleanOutboundText(tidyPunctuation(item.value)), item.value);
    assert.ok(item.value.length <= QQ_TEXT_CHARS);
    wellFormed(item.value);
  }
  assert.match(reply, /export const MAX_OUTBOUND_CHARS = 1500/);
  assert.match(reply, /Math\.min\(4500, Math\.max\(700, typing\)\)/);
  assert.ok(hub.indexOf('const guarded = guardOutgoing') < hub.indexOf('const next = await hooks.items'));
  assert.ok(hub.indexOf('if (inGroup && items.length > 3)') < hub.indexOf('const next = await hooks.items'));
  const capSource = reply.slice(reply.indexOf('export function capOutboundSegments'), reply.indexOf('/** 最终平台出口'));
  const cap = runInNewContext(capSource.replace('export function', 'function') + '\ncapOutboundSegments', { MAX_OUTBOUND_CHARS: 1500 });
  const tidySource = reply.slice(reply.indexOf('export function tidyPunctuation'), reply.indexOf('/** 剥掉正文里残留的沉默标记'));
  const tidy = runInNewContext(tidySource.replace('export function', 'function') + '\ntidyPunctuation', { codeRanges: () => [] });
  for (const size of [2500, 4500, 8000]) {
    const text = prose(size) + '[E1]。\nE1 —— 作者，《书名》，第12页。';
    const items = splitLongItems([{ kind: 'text', value: after.guardOutgoing(text).text }]);
    const sent = [], delays = [];
    const context = { items, disposed: false, outputScope: { getStore: () => ({ sent: 0 }) }, targets: items.map(() => ({})), missedAt: [],
      sendText: async (_chat, value) => {
        assert.equal(tidy(value), value);
        assert.equal(cleanOutboundText(value), value);
        const message = cleanOutboundSegments(cleanOutboundSegments([{ type: 'text', data: { text: value } }]));
        const capped = cap(message);
        assert.equal(capped.trimmed, false);
        assert.equal(capped.message[0].data.text, value);
        sent.push(capped.message[0].data.text);
      },
      pause: async ms => { delays.push(ms); }, bubbleDelay: () => 4500, mood: () => ({ delay: 1 }), chatId: 'group:synthetic', opts: {},
      interacted: new Set(), sentTexts: [], sentItems: [], log: { debug() {} } };
    const loop = hub.slice(hub.indexOf('      for (let i = 0; i < items.length; i++) {', hub.indexOf('const sentItems = []')), hub.indexOf('    })', hub.indexOf('const sentItems = []')));
    await runInNewContext('(async () => {' + loop + '})()', context);
    assert.equal(sent.join(''), text);
    assert.equal(delays.length, items.length - 1);
    assert.ok(delays.every(ms => ms === 4500));
  }
});
