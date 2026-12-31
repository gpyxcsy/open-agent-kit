import assert from 'node:assert/strict';
import { planAssistantRewind } from './index.js';

// Simulate a real DSH 0.2.2-rc.5 QQ/Aurabot session where:
// - user messages have source.kind === 'aurabot' (hidden in DSH UI)
// - assistant messages store message UUID at `data.message.id` (NOT `data.id`)
const events = [
  { seq: 6, type: 'turn/start', data: { turn: 1 } },
  { seq: 10, type: 'user/message', data: { id: 'u1', source: { kind: 'aurabot' }, content: [{ type: 'text', text: '主人：你好' }] } },
  { seq: 11, type: 'user/message', data: { id: 't1', source: { kind: 'time-context' }, content: [] } },
  { seq: 15, type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [] } } },
  { seq: 17, type: 'turn/end', data: { turn: 1 } },
  { seq: 20, type: 'turn/start', data: { turn: 2 } },
  { seq: 23, type: 'user/message', data: { id: 'u2', source: { kind: 'aurabot' }, content: [{ type: 'text', text: '主人：再说一遍' }] } },
  { seq: 26, type: 'assistant/message', data: { turn: 2, step: 1, message: { id: 'a2', role: 'assistant', content: [] } } },
  { seq: 28, type: 'turn/end', data: { turn: 2 } },
];
const surface = [10, 11, 15, 23, 26];

const p2 = planAssistantRewind(events, surface, 'a2');
assert.equal(p2.ok, true);
assert.equal(p2.targetSeq, 23);
assert.deepEqual(p2.shadowedSeqs, [23, 26]);
assert.equal(p2.surfaceStart, 23);
assert.equal(p2.surfaceEnd, 26);

const p1 = planAssistantRewind(events, surface, 'a1');
assert.equal(p1.ok, true);
assert.equal(p1.targetSeq, 10);
assert.deepEqual(p1.shadowedSeqs, [10, 11, 15, 23, 26]);

const miss = planAssistantRewind(events, surface, 'nonexistent');
assert.equal(miss.ok, false);
assert.equal(miss.status, 404);

console.log('TEST PASSED: planAssistantRewind');
