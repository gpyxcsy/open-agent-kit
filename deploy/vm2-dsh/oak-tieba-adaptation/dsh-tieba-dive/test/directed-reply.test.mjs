import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { directedReplyText } from '../lib/tieba.js'
test('parent-floor replies render an explicit recipient without subPostId', () => {
 assert.equal(directedReplyText({content:'回复内容',replyName:'对方',replyPortrait:'tb.abc',replyUid:'123'}),'回复 #(reply, tb.abc, 对方) :回复内容')
})
test('child replies use the same directed recipient format', () => {
 assert.equal(directedReplyText({content:'内容',replyName:'对方',replyPortrait:'tb.abc',replyUid:'123',subPostId:'456'}),'回复 #(reply, tb.abc, 对方) :内容')
})
test('missing recipient metadata fails closed', () => {
 for(const field of ['replyName','replyPortrait','replyUid']){
  const args={content:'内容',replyName:'对方',replyPortrait:'tb.abc',replyUid:'123'};delete args[field]
  assert.throws(()=>directedReplyText(args),/避免丢失回复对象/)
 }
})
test('replySub does not condition recipient formatting on child ID', () => {
 const src=fs.readFileSync(new URL('../lib/tieba.js',import.meta.url),'utf8')
 const handler=src.slice(src.indexOf('export async function replySub'),src.indexOf('export async function findFloorOfSubPost'))
 assert.match(handler,/const text = directedReplyText/)
 assert.doesNotMatch(handler,/if \(subPostId\)/)
})
